import { NextRequest, NextResponse }             from 'next/server'
import { createAdminClient }                     from '@/lib/supabase/admin'
import crypto                                    from 'node:crypto'
import { uploadToR2, r2SignedUrl, R2_CONFIGURED } from '@/lib/storage/r2'

export const maxDuration = 60 // seconds — file upload to storage can be slow

const MAX_SIZE = 20 * 1024 * 1024 // 20 MB

// POST /api/portal/[token]/upload
// Multipart form: file, document_type_id, period_key
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token: rawToken } = await params
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
  const admin     = createAdminClient()

  // 1. Validate token
  const { data: tokenRow } = await admin
    .from('client_portal_tokens')
    .select('id, org_id, client_id, expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle()

  if (!tokenRow || new Date(tokenRow.expires_at) < new Date()) {
    return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  }

  const { org_id, client_id } = tokenRow

  // 2a. Presigned-upload completion path: browser uploaded directly to R2.
  //     Body is JSON with { storage_key, file_name, file_size, mime_type, document_type_id, period_key }.
  //     We skip all file-byte handling and go straight to DB recording.
  const reqContentType = req.headers.get('content-type') ?? ''
  if (reqContentType.includes('application/json')) {
    const body = await req.json()
    const { storage_key, file_name, file_size, mime_type, document_type_id: dtId, period_key: pk, task_id: taskId, header_name: hName } = body
    if (!storage_key) return NextResponse.json({ error: 'storage_key required' }, { status: 400 })
    if (!pk)          return NextResponse.json({ error: 'period_key required' },  { status: 400 })

    const r2SignedUrl = await import('@/lib/storage/r2').then(m => m.r2SignedUrl)
    const publicUrl   = await r2SignedUrl(storage_key, 604800)

    if (!dtId && taskId) {
      await admin.from('task_attachments').insert({
        task_id: taskId, org_id, file_url: publicUrl, file_name: file_name ?? storage_key.split('/').pop(),
        file_size: file_size ?? 0, mime_type: mime_type ?? 'application/octet-stream',
        uploaded_by: null, attachment_type: 'client_upload', drive_url: null,
      })
      return NextResponse.json({ success: true })
    }

    if (dtId) {
      const { data: docType } = await admin.from('client_document_types').select('id, name, category, linked_task_types').eq('id', dtId).eq('org_id', org_id).eq('is_active', true).maybeSingle()
      if (!docType) return NextResponse.json({ error: 'Document type not found' }, { status: 404 })
      await admin.from('client_document_uploads').delete().eq('client_id', client_id).eq('document_type_id', dtId).eq('period_key', pk)
      const { data: upload } = await admin.from('client_document_uploads').insert({ org_id, client_id, document_type_id: dtId, period_key: pk, file_url: publicUrl, file_name: file_name ?? storage_key.split('/').pop(), file_size: file_size ?? 0, mime_type: mime_type ?? '' }).select('id').maybeSingle()
      if (upload) await autoLinkToTasks({ admin, upload, docType, org_id, client_id, periodKey: pk, publicUrl, fileName: file_name, fileSize: file_size ?? 0, mimeType: mime_type ?? '' })
      return NextResponse.json({ success: true, upload_id: upload?.id })
    }

    return NextResponse.json({ error: 'document_type_id or task_id required' }, { status: 400 })
  }

  // 2. Reject oversized requests BEFORE parsing the body into memory.
  // Content-Length is set by all standard HTTP clients. Checking here prevents
  // a 500 MB multipart from being buffered into RAM before we can reject it.
  const contentLength = parseInt(req.headers.get('content-length') ?? '0', 10)
  if (contentLength > MAX_SIZE) {
    return NextResponse.json({ error: 'File exceeds 20 MB limit' }, { status: 400 })
  }

  // 3. Parse form data (now safe — we already know it's within size)
  let formData: FormData
  try {
    formData = await req.formData()
  } catch {
    return NextResponse.json({ error: 'Invalid form data' }, { status: 400 })
  }

  const file           = formData.get('file') as File | null
  const documentTypeId = formData.get('document_type_id') as string | null
  const periodKey      = formData.get('period_key') as string | null
  // Fallback fields used when no doc type is configured yet
  const headerName     = formData.get('header_name') as string | null
  const taskIdFallback = formData.get('task_id') as string | null

  if (!file)      return NextResponse.json({ error: 'file is required' }, { status: 400 })
  if (!periodKey) return NextResponse.json({ error: 'period_key is required' }, { status: 400 })
  // Double-check actual file size (catches Content-Length spoofing)
  if (file.size > MAX_SIZE) return NextResponse.json({ error: 'File exceeds 20 MB limit' }, { status: 400 })

  // 3. Resolve document type — optional if task_id + header_name provided as fallback
  let docType: { id: string; name: string; category: string; linked_task_types: string[] } | null = null

  if (documentTypeId) {
    const { data } = await admin
      .from('client_document_types')
      .select('id, name, category, linked_task_types')
      .eq('id', documentTypeId)
      .eq('org_id', org_id)
      .eq('is_active', true)
      .maybeSingle()
    if (!data) return NextResponse.json({ error: 'Document type not found' }, { status: 404 })
    docType = data
  } else if (!taskIdFallback) {
    // Neither doc type nor task fallback — can't proceed
    return NextResponse.json({ error: 'document_type_id or task_id is required' }, { status: 400 })
  }

  // 4. Upload file to R2
  const fileBuffer  = Buffer.from(await file.arrayBuffer())
  const safeName    = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
  const typeSegment = documentTypeId ?? 'direct'
  const storagePath = `portal/${org_id}/${client_id}/${typeSegment}/${periodKey}/${Date.now()}_${safeName}`

  function normaliseContentType(mime: string): string {
    if (!mime) return 'application/octet-stream'
    const zipTypes = ['application/x-zip-compressed', 'application/x-zip', 'application/zip', 'multipart/x-zip']
    if (zipTypes.includes(mime)) return 'application/zip'
    return mime
  }

  const uploadContentType = normaliseContentType(file.type || 'application/octet-stream')

  let publicUrl: string
  if (R2_CONFIGURED) {
    // ── R2 path ────────────────────────────────────────────────────────────────
    try {
      await uploadToR2(storagePath, fileBuffer, uploadContentType)
    } catch (err: any) {
      console.error('[portal-upload] R2 upload error:', err?.message)
      return NextResponse.json({ error: 'Storage upload failed' }, { status: 500 })
    }
    // 7-day presigned URL stored in file_url — long enough for any active portal session
    publicUrl = await r2SignedUrl(storagePath, 604800)
  } else {
    // ── Supabase Storage fallback ──────────────────────────────────────────────
    const { error: storageErr } = await admin.storage
      .from('task-attachments')
      .upload(storagePath, fileBuffer, { contentType: uploadContentType, upsert: false })
    if (storageErr) {
      console.error('[portal-upload] Supabase storage error:', storageErr.message)
      return NextResponse.json({ error: 'Storage upload failed' }, { status: 500 })
    }
    const { data: urlData } = admin.storage.from('task-attachments').getPublicUrl(storagePath)
    publicUrl = urlData.publicUrl
  }

  // 5a. FALLBACK PATH: no doc type configured — attach directly to the specific task
  if (!docType && taskIdFallback) {
    const { data: attachment } = await admin
      .from('task_attachments')
      .insert({
        task_id:         taskIdFallback,
        org_id,
        file_url:        publicUrl,
        file_name:       file.name,
        file_size:       file.size,
        mime_type:       file.type || 'application/octet-stream',
        uploaded_by:     null,
        attachment_type: 'client_upload',
        drive_url:       null,
      })
      .select('id')
      .maybeSingle()

    // Fire upload notification
    try {
      const { inngest } = await import('@/lib/inngest/client')
      await inngest.send({
        name: 'client/document-uploaded',
        data: {
          org_id, client_id,
          upload_id:     attachment?.id ?? '',
          doc_type_name: headerName ?? file.name,
          period_key:    periodKey,
          task_ids:      [taskIdFallback],
        },
      })
    } catch (e) { console.error('[portal-upload] inngest send error:', e) }

    return NextResponse.json({ success: true })
  }

  // 5b. DOC-TYPE PATH: upsert client_document_uploads (replace same period + type)
  await admin
    .from('client_document_uploads')
    .delete()
    .eq('client_id', client_id)
    .eq('document_type_id', documentTypeId!)
    .eq('period_key', periodKey)

  const { data: upload, error: uploadError } = await admin
    .from('client_document_uploads')
    .insert({
      org_id,
      client_id,
      document_type_id: documentTypeId!,
      period_key:        periodKey,
      file_url:          publicUrl,
      file_name:         file.name,
      file_size:         file.size,
      mime_type:         file.type,
    })
    .select('id')
    .maybeSingle()

  if (uploadError || !upload) {
    console.error('[portal-upload] db insert error:', uploadError?.message)
    return NextResponse.json({ error: 'Failed to record upload' }, { status: 500 })
  }

  // 6. Auto-link to matching tasks
  await autoLinkToTasks({ admin, upload, docType: docType!, org_id, client_id, periodKey, publicUrl, fileName: file.name, fileSize: file.size, mimeType: file.type })

  return NextResponse.json({ success: true, upload_id: upload.id })
}

// ── Auto-link logic ─────────────────────────────────────────────────────────

async function autoLinkToTasks({
  admin, upload, docType, org_id, client_id, periodKey, publicUrl, fileName, fileSize, mimeType,
}: {
  admin: ReturnType<typeof createAdminClient>
  upload: { id: string }
  docType: { id: string; name: string; category: string; linked_task_types: string[] }
  org_id: string
  client_id: string
  periodKey: string
  publicUrl: string
  fileName: string
  fileSize: number
  mimeType: string
}) {
  // Evergreen docs link to all open tasks for this client
  const linkedTaskTypes: string[] = docType.linked_task_types ?? []
  if (linkedTaskTypes.length === 0) return

  // Resolve period to month_key + year if applicable
  // period_key: 'evergreen' | 'apr-2026' | 'q1-2026' | '2026'
  let monthKey: string | null = null
  let year:     string | null = null

  if (periodKey !== 'evergreen') {
    const parts = periodKey.split('-')
    if (parts.length === 2 && isNaN(Number(parts[0]))) {
      // monthly: 'apr-2026'
      monthKey = parts[0]
      year     = parts[1]
    } else if (parts.length === 2 && parts[0].startsWith('q')) {
      // quarterly: 'q1-2026' — link to all months in that quarter
      year = parts[1]
    } else if (parts.length === 1) {
      // annual
      year = parts[0]
    }
  }

  // Find matching ca_task_instances for this client
  let instanceQuery = admin
    .from('ca_task_instances')
    .select(`
      id, task_id, month_key, due_date,
      assignment:ca_client_assignments!ca_task_instances_assignment_id_fkey(
        master_task:ca_master_tasks!ca_client_assignments_master_task_id_fkey(
          name, task_types, attachment_headers
        )
      )
    `)
    .eq('org_id', org_id)

  if (year)     instanceQuery = instanceQuery.ilike('due_date', `${year}-%`)
  if (monthKey) instanceQuery = instanceQuery.eq('month_key', monthKey)

  const { data: instances } = await instanceQuery

  if (!instances?.length) return

  // Filter to instances for this client whose master task name is in linked_task_types
  const { data: clientAssignments } = await admin
    .from('ca_client_assignments')
    .select('id')
    .eq('client_id', client_id)
    .eq('org_id', org_id)
    .eq('is_active', true)

  const clientAssignmentIds = new Set((clientAssignments ?? []).map((a: any) => a.id))

  const matchingInstances = instances.filter((inst: any) => {
    if (!clientAssignmentIds.has(inst.assignment?.id ?? '')) {
      // The assignment id isn't on the instance directly, need to check via join
      return false
    }
    const masterName: string = inst.assignment?.master_task?.name ?? ''
    return linkedTaskTypes.some(t => t.toLowerCase() === masterName.toLowerCase())
  })

  // Re-query with assignment_id explicitly
  const { data: instances2 } = await admin
    .from('ca_task_instances')
    .select(`
      id, task_id, month_key, due_date, assignment_id,
      assignment:ca_client_assignments!ca_task_instances_assignment_id_fkey(
        id, client_id,
        master_task:ca_master_tasks!ca_client_assignments_master_task_id_fkey(
          name, task_types, attachment_headers
        )
      )
    `)
    .eq('org_id', org_id)
    .in('assignment_id', Array.from(clientAssignmentIds))

  const filtered = (instances2 ?? []).filter((inst: any) => {
    const masterName: string = inst.assignment?.master_task?.name ?? ''
    if (!linkedTaskTypes.some(t => t.toLowerCase() === masterName.toLowerCase())) return false
    if (periodKey === 'evergreen') return true
    if (year && !inst.due_date.startsWith(year)) return false
    if (monthKey && inst.month_key !== monthKey) return false
    return true
  })

  if (!filtered.length) return

  for (const inst of filtered) {
    const taskId = inst.task_id as string

    // Insert task_attachment
    const { data: attachment } = await admin
      .from('task_attachments')
      .insert({
        task_id:         taskId,
        org_id,
        file_url:        publicUrl,
        file_name:       fileName,
        file_size:       fileSize,
        mime_type:       mimeType,
        uploaded_by:     null,
        attachment_type: 'client_upload',
        drive_url:       null,
      })
      .select('id')
      .maybeSingle()

    // Insert link (ignore if already exists)
    await admin
      .from('client_doc_task_links')
      .upsert({
        upload_id:     upload.id,
        task_id:       taskId,
        attachment_id: attachment?.id ?? null,
      }, { onConflict: 'upload_id,task_id', ignoreDuplicates: true })

    // Check if all attachment_headers for this task now have uploads
    const attachmentHeaders: string[] = (inst.assignment as any)?.master_task?.attachment_headers ?? []
    if (attachmentHeaders.length > 0) {
      await checkAndMarkDocsComplete({ admin, taskId, org_id, client_id, attachmentHeaders, year: year ?? '', monthKey })
    }
  }

  // Fire Inngest event to notify CA assignee
  try {
    const { inngest } = await import('@/lib/inngest/client')
    await inngest.send({
      name: 'client/document-uploaded',
      data: {
        org_id,
        client_id,
        upload_id:  upload.id,
        doc_type_name: docType.name,
        period_key: periodKey,
        task_ids:   filtered.map((i: any) => i.task_id),
      },
    })
  } catch (e) {
    console.error('[portal-upload] inngest send error:', e)
  }
}

async function checkAndMarkDocsComplete({
  admin, taskId, org_id, client_id, attachmentHeaders, year, monthKey,
}: {
  admin: ReturnType<typeof createAdminClient>
  taskId: string
  org_id: string
  client_id: string
  attachmentHeaders: string[]
  year: string
  monthKey: string | null
}) {
  // Get all doc types for this org by name
  const { data: docTypes } = await admin
    .from('client_document_types')
    .select('id, name')
    .eq('org_id', org_id)
    .eq('is_active', true)

  if (!docTypes?.length) return

  const dtByName = new Map(docTypes.map((d: any) => [d.name.toLowerCase(), d.id as string]))

  // For each attachment header, check if we have an upload for this client/period
  let allUploaded = true
  for (const header of attachmentHeaders) {
    const dtId = dtByName.get(header.toLowerCase())
    if (!dtId) { allUploaded = false; break }

    // Check for a period upload or evergreen
    const { data: uploads } = await admin
      .from('client_document_uploads')
      .select('id')
      .eq('client_id', client_id)
      .eq('document_type_id', dtId)
      .or(
        monthKey && year
          ? `period_key.eq.${monthKey}-${year},period_key.eq.evergreen`
          : `period_key.eq.evergreen${year ? `,period_key.eq.${year}` : ''}`
      )
      .limit(1)

    if (!uploads?.length) { allUploaded = false; break }
  }

  if (allUploaded) {
    // Mark task as docs complete.
    //
    // custom_fields MERGES, it does not overwrite (CLAUDE.md rule 6). Writing
    // the object wholesale here dropped every other key off the task — most
    // importantly _assignment_id, which TasksFetcher keys the CA dedupe,
    // _lead_days and _ca_annual off. A client finishing their uploads
    // quietly severed the task from its master task, so it stopped counting as
    // an annual compliance task and started looking like a duplicate.
    //
    // Read-then-merge rather than a jsonb concat because this goes through the
    // supabase-js client, which has no operator for it. One extra read, only on
    // the run where the last document lands.
    const { data: existingTask } = await admin
      .from('tasks')
      .select('custom_fields')
      .eq('id', taskId)
      .maybeSingle()

    await admin
      .from('tasks')
      .update({
        custom_fields: {
          ...((existingTask?.custom_fields as Record<string, unknown> | null) ?? {}),
          _ca_compliance: true, _triggered: true, _docs_complete: true,
        },
      })
      .eq('id', taskId)
      // Only advance a task that is still open and un-submitted. The waiting
      // statuses belong here: "Pending from Client" is the natural state for a
      // task that is waiting on exactly this upload, so leaving it out would
      // mean the one status that best describes the task is the one that stops
      // the upload from completing it.
      .in('status', ['todo', 'pending_senior', 'pending_client'])
  }
}
