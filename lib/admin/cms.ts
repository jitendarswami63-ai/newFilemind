import 'server-only'
import { getAdminClient } from './data'
import { logAdminAction } from './audit'
import { CMSData, DEFAULT_CMS_DATA, normalizeCMSData } from './types'

export { type CMSData, DEFAULT_CMS_DATA }

export async function getPublishedCMSSection(sectionId = 'global'): Promise<{
  published: CMSData
  publishedAt: string | null
}> {
  try {
    const supabase = getAdminClient()
    const { data, error } = await supabase
      .from('website_content')
      .select('id, published_content, published_at')
      .eq('id', sectionId)
      .maybeSingle()

    if (error || !data) {
      return {
        published: DEFAULT_CMS_DATA,
        publishedAt: null,
      }
    }

    return {
      published: normalizeCMSData(data.published_content),
      publishedAt: data.published_at || null,
    }
  } catch {
    return {
      published: DEFAULT_CMS_DATA,
      publishedAt: null,
    }
  }
}

export async function getCMSSection(sectionId = 'global'): Promise<{
  draft: CMSData
  published: CMSData
  publishedAt: string | null
  updatedAt: string
  hasUnpublishedChanges: boolean
}> {
  try {
    const supabase = getAdminClient()
    const { data, error } = await supabase
      .from('website_content')
      .select('*')
      .eq('id', sectionId)
      .maybeSingle()

    if (error || !data) {
      return {
        draft: DEFAULT_CMS_DATA,
        published: DEFAULT_CMS_DATA,
        publishedAt: null,
        updatedAt: new Date().toISOString(),
        hasUnpublishedChanges: false,
      }
    }

    const draft = normalizeCMSData(data.draft_content)
    const published = normalizeCMSData(data.published_content)
    const hasUnpublishedChanges = JSON.stringify(draft) !== JSON.stringify(published)

    return {
      draft,
      published,
      publishedAt: data.published_at || null,
      updatedAt: data.updated_at || new Date().toISOString(),
      hasUnpublishedChanges,
    }
  } catch {
    return {
      draft: DEFAULT_CMS_DATA,
      published: DEFAULT_CMS_DATA,
      publishedAt: null,
      updatedAt: new Date().toISOString(),
      hasUnpublishedChanges: false,
    }
  }
}

export async function saveCMSDraft(
  draft: CMSData,
  adminUser: { id: string; email: string },
  sectionId = 'global'
) {
  const supabase = getAdminClient()
  const { data: existing, error: readErr } = await supabase
    .from('website_content')
    .select('published_content')
    .eq('id', sectionId)
    .maybeSingle()

  if (readErr && (readErr.code === 'PGRST205' || readErr.message?.includes('website_content'))) {
    throw new Error("Database table 'website_content' does not exist yet. Please run migration 10 in your Supabase SQL Editor.")
  }

  const normalizedDraft = normalizeCMSData(draft)
  const publishedContent = normalizeCMSData(existing?.published_content)

  const { error } = await supabase.from('website_content').upsert(
    {
      id: sectionId,
      draft_content: normalizedDraft,
      published_content: publishedContent,
      updated_by: adminUser.email,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' }
  )

  if (error) {
    if (error.code === 'PGRST205' || error.message?.includes('website_content')) {
      throw new Error("Database table 'website_content' does not exist yet. Please run migration 10 in your Supabase SQL Editor.")
    }
    throw new Error(`Failed to save CMS draft: ${error.message}`)
  }

  await logAdminAction({
    adminId: adminUser.id,
    adminEmail: adminUser.email,
    actionType: 'cms.draft_saved',
    targetId: sectionId,
    reason: `Saved CMS draft for section: ${sectionId}`,
    details: { sectionId },
  })

  return { success: true }
}

export async function publishCMSContent(
  adminUser: { id: string; email: string },
  sectionId = 'global',
  directDraft?: CMSData
) {
  const supabase = getAdminClient()
  const now = new Date().toISOString()

  let contentToPublish: CMSData = DEFAULT_CMS_DATA

  if (directDraft) {
    contentToPublish = directDraft
  } else {
    const { data: existing, error: fetchErr } = await supabase
      .from('website_content')
      .select('draft_content')
      .eq('id', sectionId)
      .maybeSingle()

    if (fetchErr) {
      if (fetchErr.code === 'PGRST205' || fetchErr.message?.includes('website_content')) {
        throw new Error("Database table 'website_content' does not exist yet. Please run migration 10 in your Supabase SQL Editor.")
      }
      throw new Error(`Failed to read draft: ${fetchErr.message}`)
    }

    if (!existing || !existing.draft_content) {
      throw new Error('No draft content found to publish. Please enter your changes and click Publish Live.')
    }

    contentToPublish = existing.draft_content
  }

  const normalizedToPublish = normalizeCMSData(contentToPublish)

  const { error } = await supabase.from('website_content').upsert(
    {
      id: sectionId,
      draft_content: normalizedToPublish,
      published_content: normalizedToPublish,
      published_at: now,
      updated_by: adminUser.email,
      updated_at: now,
    },
    { onConflict: 'id' }
  )

  if (error) {
    if (error.code === 'PGRST205' || error.message?.includes('website_content')) {
      throw new Error("Database table 'website_content' does not exist yet. Please run migration 10 in your Supabase SQL Editor.")
    }
    throw new Error(`Failed to publish CMS content: ${error.message}`)
  }

  await logAdminAction({
    adminId: adminUser.id,
    adminEmail: adminUser.email,
    actionType: 'cms.published',
    targetId: sectionId,
    reason: `Published CMS content for section: ${sectionId}`,
    details: { sectionId, publishedAt: now },
  })

  return { success: true, publishedAt: now, published: normalizedToPublish }
}

export async function discardCMSDraft(
  adminUser: { id: string; email: string },
  sectionId = 'global'
) {
  const supabase = getAdminClient()
  const { data: existing, error: fetchErr } = await supabase
    .from('website_content')
    .select('published_content')
    .eq('id', sectionId)
    .maybeSingle()

  if (fetchErr) {
    if (fetchErr.code === 'PGRST205' || fetchErr.message?.includes('website_content')) {
      throw new Error("Database table 'website_content' does not exist yet. Please run migration 10 in your Supabase SQL Editor.")
    }
    throw new Error(`Failed to revert: ${fetchErr.message}`)
  }

  if (!existing) {
    return { success: true }
  }

  const { error } = await supabase
    .from('website_content')
    .update({
      draft_content: existing.published_content,
      updated_by: adminUser.email,
      updated_at: new Date().toISOString(),
    })
    .eq('id', sectionId)

  if (error) {
    throw new Error(`Failed to discard CMS draft: ${error.message}`)
  }

  await logAdminAction({
    adminId: adminUser.id,
    adminEmail: adminUser.email,
    actionType: 'cms.draft_discarded',
    targetId: sectionId,
    reason: `Discarded CMS draft for section: ${sectionId}`,
    details: { sectionId },
  })

  return { success: true }
}
