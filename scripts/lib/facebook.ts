import { chromium, type Page } from 'playwright'
import { FACEBOOK_PAGE_URL, PAGE_ID } from '../../src/lib/menu-schema.ts'

interface FacebookStoryCandidate {
  postId: string
  creationTime: number
  imageUrl: string
  postUrl: string
  photoId?: string
  photoUrl?: string
  imageWidth?: number
  imageHeight?: number
}

export interface FacebookPostTarget {
  postId: string
  creationTime?: number
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFacebookCdnUrl(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return parsed.protocol === 'https:'
    && (parsed.hostname === 'fbcdn.net' || parsed.hostname.endsWith('.fbcdn.net'))
}

function containsFacebookCdnImage(value: unknown): boolean {
  if (typeof value === 'string') return isFacebookCdnUrl(value)
  if (Array.isArray(value)) return value.some(containsFacebookCdnImage)
  if (!isRecord(value)) return false
  return Object.values(value).some(containsFacebookCdnImage)
}

function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&amp;/giu, '&')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/gu, (_, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
}

function metaProperties(html: string): Map<string, Set<string>> {
  const properties = new Map<string, Set<string>>()
  for (const tag of html.match(/<meta\b[^>]*>/giu) ?? []) {
    const attributes = new Map<string, string>()
    const attributePattern = /([\w:.-]+)\s*=\s*(["'])(.*?)\2/gu
    for (const match of tag.matchAll(attributePattern)) {
      const [, name, , value] = match
      if (name && value !== undefined) attributes.set(name.toLocaleLowerCase('en-US'), value)
    }
    const property = attributes.get('property')?.toLocaleLowerCase('en-US')
    const content = attributes.get('content')
    if (!property || content === undefined) continue
    const values = properties.get(property) ?? new Set<string>()
    values.add(decodeHtmlAttribute(content))
    properties.set(property, values)
  }
  return properties
}

function hasExactFacebookPost(url: URL, target: FacebookPostTarget): boolean {
  if (url.protocol !== 'https:') return false
  if (!(url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com'))) return false
  const numericTokens: string[] = `${decodeURIComponent(url.pathname)}${url.search}`.match(/\d+/gu) ?? []
  return numericTokens.includes(PAGE_ID) && numericTokens.includes(target.postId)
}

export function extractTargetedPermalinkImage(
  html: string,
  target: FacebookPostTarget,
): string | undefined {
  if (!/^\d+$/.test(target.postId)) return undefined
  const properties = metaProperties(html)
  const canonicalUrls = properties.get('og:url') ?? new Set<string>()
  const imageUrls = properties.get('og:image') ?? new Set<string>()
  if (canonicalUrls.size !== 1 || imageUrls.size !== 1) return undefined

  try {
    const [canonicalUrl] = canonicalUrls
    const [imageUrl] = imageUrls
    if (!canonicalUrl || !imageUrl || !hasExactFacebookPost(new URL(canonicalUrl), target)) {
      return undefined
    }
    if (!isFacebookCdnUrl(imageUrl)) return undefined
    return imageUrl
  } catch {
    return undefined
  }
}

export async function targetedPermalinkCandidate(
  page: Page,
  target: FacebookPostTarget,
): Promise<FacebookStoryCandidate | undefined> {
  if (!Number.isSafeInteger(target.creationTime) || Number(target.creationTime) <= 0) {
    return undefined
  }
  const postUrl = `https://www.facebook.com/permalink.php?story_fbid=${target.postId}&id=${PAGE_ID}`
  // Use a real page navigation. Facebook currently returns HTTP 400 to
  // Playwright's API-style request client even when the public browser page is
  // available, and the browser page preserves the feed context and cookies.
  const response = await page.goto(postUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 45_000,
  })
  if (!response?.ok()) return undefined
  const imageUrl = extractTargetedPermalinkImage(await page.content(), target)
  if (!imageUrl) return undefined
  return {
    postId: target.postId,
    creationTime: Number(target.creationTime),
    imageUrl,
    postUrl,
  }
}

function* recordsIn(value: unknown): Generator<JsonRecord> {
  if (Array.isArray(value)) {
    for (const entry of value) yield* recordsIn(entry)
    return
  }
  if (!isRecord(value)) return

  yield value
  for (const entry of Object.values(value)) yield* recordsIn(entry)
}

function directAuthorIds(record: JsonRecord): string[] {
  const ids: string[] = []
  if (Array.isArray(record.actors)) {
    for (const actor of record.actors) {
      if (isRecord(actor) && typeof actor.id === 'string') ids.push(actor.id)
    }
  }
  for (const field of ['actor_id', 'page_id'] as const) {
    if (typeof record[field] === 'string') ids.push(record[field])
  }
  return ids
}

function mediaFromAttachment(attachment: JsonRecord): JsonRecord | undefined {
  const styles = attachment.styles
  if (isRecord(styles) && isRecord(styles.attachment) && isRecord(styles.attachment.media)) {
    return styles.attachment.media
  }
  return isRecord(attachment.media) ? attachment.media : undefined
}

interface FacebookPhoto {
  imageUrl: string
  photoId?: string
  photoUrl?: string
  imageWidth?: number
  imageHeight?: number
}

function exactPhotoPageUrl(value: unknown, photoId: string): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || !['facebook.com', 'www.facebook.com'].includes(url.hostname)
      || url.port || url.username || url.password) {
      return undefined
    }
    if (!['/photo/', '/photo.php'].includes(url.pathname)) return undefined
    const photoIds = url.searchParams.getAll('fbid')
    if (photoIds.length !== 1 || photoIds[0] !== photoId) return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

function directPhoto(record: JsonRecord): FacebookPhoto | undefined {
  if (!Array.isArray(record.attachments)) return undefined
  const photos = new Map<string, FacebookPhoto>()

  for (const attachment of record.attachments) {
    if (!isRecord(attachment)) continue
    const media = mediaFromAttachment(attachment)
    if (!media || !isRecord(media.photo_image) || typeof media.photo_image.uri !== 'string') continue
    const uri = media.photo_image.uri
    if (!isFacebookCdnUrl(uri)) continue
    const photoId = typeof media.id === 'string' && /^\d+$/.test(media.id)
      ? media.id
      : undefined
    const photoUrl = photoId ? exactPhotoPageUrl(media.url, photoId) : undefined
    const width = media.photo_image.width
    const height = media.photo_image.height
    const dimensionsValid = Number.isSafeInteger(width) && Number(width) > 0
      && Number.isSafeInteger(height) && Number(height) > 0
    const photo: FacebookPhoto = {
      imageUrl: uri,
      ...(photoId ? { photoId } : {}),
      ...(photoUrl ? { photoUrl } : {}),
      ...(dimensionsValid ? { imageWidth: Number(width), imageHeight: Number(height) } : {}),
    }
    const previous = photos.get(uri)
    if (previous && (
      previous.photoId !== photo.photoId ||
      previous.imageWidth !== photo.imageWidth ||
      previous.imageHeight !== photo.imageHeight
    )) return undefined
    photos.set(uri, photo)
  }

  // Daily menus are single-image posts. Choosing among different photos would
  // reintroduce guesswork, so an ambiguous post is intentionally unavailable.
  if (photos.size !== 1) return undefined
  return photos.values().next().value as FacebookPhoto
}

function candidateFromRecord(record: JsonRecord): FacebookStoryCandidate | undefined {
  if (typeof record.post_id !== 'string' || !/^\d+$/.test(record.post_id)) return undefined
  if (!Number.isSafeInteger(record.creation_time) || Number(record.creation_time) <= 0) return undefined
  if (!directAuthorIds(record).includes(PAGE_ID)) return undefined
  const photo = directPhoto(record)
  if (!photo) return undefined

  const postId = record.post_id
  return {
    postId,
    creationTime: Number(record.creation_time),
    ...photo,
    postUrl: `https://www.facebook.com/permalink.php?story_fbid=${postId}&id=${PAGE_ID}`,
  }
}

function isPageStory(record: JsonRecord): boolean {
  return typeof record.post_id === 'string'
    && /^\d+$/.test(record.post_id)
    && Number.isSafeInteger(record.creation_time)
    && Number(record.creation_time) > 0
    && directAuthorIds(record).includes(PAGE_ID)
}

function carriesUnusableMedia(record: JsonRecord): boolean {
  if (!Array.isArray(record.attachments) || record.attachments.length === 0) return false
  return record.attachments.some(
    (attachment) => isRecord(attachment) && containsFacebookCdnImage(mediaFromAttachment(attachment)),
  )
}

interface FacebookFeedInspection {
  candidates: FacebookStoryCandidate[]
  /** Page-authored story records this parser understood, with or without an image. */
  pageStories: number
  /** Page stories whose attachment media holds an image this parser could not resolve to exactly one photo. */
  unusableMediaStories: number
}

// Ignore explicit special offers before spending quota on the photo. Never
// match against unrelated comments, neighboring stories or image alt text.
function specialOffer(record: JsonRecord): boolean {
  if (!isRecord(record.message) || typeof record.message.text !== 'string') return false
  const caption = record.message.text.toLocaleLowerCase('bg-BG').replace(/\s+/gu, ' ')
  return /бъдни вечер|празничн[аои] (?:меню|вечеря|оферти)|кетъринг|предварителни поръчки|промоционално меню/u.test(caption)
    || /поръчки.{0,60}до .{0,30}\d{1,2}[./]\d{1,2}[./]\d{2,4}/u.test(caption)
}

export function inspectFacebookFeed(jsonScripts: readonly string[]): FacebookFeedInspection {
  const candidates = new Map<string, FacebookStoryCandidate>()
  const ambiguousPostIds = new Set<string>()
  const excludedPostIds = new Set<string>()
  const pageStoryIds = new Set<string>()
  const unusableMediaIds = new Set<string>()

  for (const source of jsonScripts) {
    let parsed: unknown
    try {
      parsed = JSON.parse(source) as unknown
    } catch {
      continue
    }

    for (const record of recordsIn(parsed)) {
      // Facebook can split the caption and timestamp across two records.
      // Only a matching Page author and post ID can veto a photo.
      if (typeof record.post_id === 'string' && specialOffer(record) && directAuthorIds(record).includes(PAGE_ID)) {
        excludedPostIds.add(record.post_id)
      }
      if (isPageStory(record)) {
        const postId = record.post_id as string
        pageStoryIds.add(postId)
        if (!directPhoto(record) && carriesUnusableMedia(record)) unusableMediaIds.add(postId)
      }

      const candidate = candidateFromRecord(record)
      if (!candidate || ambiguousPostIds.has(candidate.postId)) continue
      const previous = candidates.get(candidate.postId)
      if (!previous) {
        candidates.set(candidate.postId, candidate)
        continue
      }
      if (
        previous.creationTime !== candidate.creationTime ||
        previous.imageUrl !== candidate.imageUrl ||
        previous.photoId !== candidate.photoId ||
        previous.imageWidth !== candidate.imageWidth ||
        previous.imageHeight !== candidate.imageHeight
      ) {
        candidates.delete(candidate.postId)
        ambiguousPostIds.add(candidate.postId)
      }
    }
  }

  for (const postId of ambiguousPostIds) unusableMediaIds.add(postId)
  // Duplicate records for one story may omit its caption.
  for (const postId of excludedPostIds) {
    candidates.delete(postId)
    unusableMediaIds.delete(postId)
  }

  return {
    candidates: [...candidates.values()].sort((a, b) => b.creationTime - a.creationTime),
    pageStories: pageStoryIds.size,
    unusableMediaStories: unusableMediaIds.size,
  }
}

interface ViewerImage {
  imageUrl: string
  width: number
  height: number
}

function largerImage(image: unknown, candidate: FacebookStoryCandidate): ViewerImage | undefined {
  if (!isRecord(image) || !candidate.imageWidth || !candidate.imageHeight) return undefined
  if (typeof image.uri !== 'string' || !isFacebookCdnUrl(image.uri)) return undefined
  if (!Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height)) return undefined
  const width = Number(image.width)
  const height = Number(image.height)
  if (width < candidate.imageWidth || height < candidate.imageHeight) return undefined
  if (width === candidate.imageWidth && height === candidate.imageHeight) return undefined
  return { imageUrl: image.uri, width, height }
}

function selectExactPhotoImage(
  jsonScripts: readonly string[],
  candidate: FacebookStoryCandidate,
  imageFromRecord: (record: JsonRecord) => unknown,
): ViewerImage | undefined {
  if (!candidate.photoId) return undefined
  let selected: ViewerImage | undefined

  for (const source of jsonScripts) {
    let parsed: unknown
    try {
      parsed = JSON.parse(source) as unknown
    } catch {
      continue
    }
    for (const record of recordsIn(parsed)) {
      const variant = largerImage(imageFromRecord(record), candidate)
      if (!variant) continue
      if (selected && (
        selected.imageUrl !== variant.imageUrl ||
        selected.width !== variant.width ||
        selected.height !== variant.height
      )) return undefined
      selected = variant
    }
  }

  return selected
}

export function extractLargerFeedImage(
  jsonScripts: readonly string[],
  candidate: FacebookStoryCandidate,
): ViewerImage | undefined {
  return selectExactPhotoImage(jsonScripts, candidate, (record) =>
    record.__typename === 'Photo' && record.id === candidate.photoId
      ? record.viewer_image
      : undefined)
}

export function extractLargerViewerImage(
  jsonScripts: readonly string[],
  candidate: FacebookStoryCandidate,
): ViewerImage | undefined {
  return selectExactPhotoImage(jsonScripts, candidate, (record) => {
    const media = record.currMedia
    return isRecord(media) && media.id === candidate.photoId ? media.image : undefined
  })
}

export function selectFacebookCandidate(
  candidates: FacebookStoryCandidate[],
  target?: FacebookPostTarget,
): FacebookStoryCandidate | undefined {
  if (!target) return candidates[0]
  return candidates.find((candidate) => candidate.postId === target.postId)
}

type FacebookMenuResult =
  | {
      status: 'ready'
      candidate: FacebookStoryCandidate
      image: Uint8Array
      mimeType: string
      alternatives?: Array<{ postId: string; creationTime: number }>
    }
  | { status: 'no-menu-post'; detail: string }

export async function fetchFacebookMenu(target?: FacebookPostTarget): Promise<FacebookMenuResult> {
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({
      locale: 'bg-BG',
      timezoneId: 'Europe/Sofia',
      viewport: { width: 1365, height: 1600 },
    })
    const page = await context.newPage()
    // The logged-out permalink page often omits embedded post data entirely.
    // Load the Page feed and parse its structured JSON records instead.
    const pageUrl = FACEBOOK_PAGE_URL
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await page.waitForFunction(
      `Array.from(document.querySelectorAll('script[type="application/json"]')).some((script) => script.textContent?.includes('"post_id"'))`,
      undefined,
      { timeout: 15_000 },
    ).catch(() => undefined)
    const jsonScripts = await page.locator('script[type="application/json"]').allTextContents()
    const inspection = inspectFacebookFeed(jsonScripts)
    let candidate = selectFacebookCandidate(inspection.candidates, target)
    // Explicitly targeted historical benchmarks are dry-run only. Facebook's
    // feed rotates older records out, so use same-document Open Graph metadata
    // from the exact permalink when a trusted reference supplies the timestamp.
    if (!candidate && target?.creationTime) {
      candidate = await targetedPermalinkCandidate(page, target)
    }
    if (!candidate) {
      const pageTitle = (await page.title()).slice(0, 120)
      const serialized = jsonScripts.join('')
      const diagnostics = {
        jsonScripts: jsonScripts.length,
        pageStories: inspection.pageStories,
        unusableMediaStories: inspection.unusableMediaStories,
        postId: serialized.match(/post_id/g)?.length ?? 0,
        creationTime: serialized.match(/creation_time/g)?.length ?? 0,
        attachments: serialized.match(/attachments/g)?.length ?? 0,
        photoImage: serialized.match(/photo_image/g)?.length ?? 0,
        pageId: serialized.match(new RegExp(PAGE_ID, 'g'))?.length ?? 0,
      }
      const evidence = `${serialized.length} bytes, title: ${pageTitle}, target: ${target?.postId ?? 'latest'}, signals: ${JSON.stringify(diagnostics)}`
      // A Page that simply has not posted a menu today is the ordinary case and
      // must not look like a broken importer. Only an unreadable feed, or a post
      // whose media this parser can no longer resolve, is a real failure.
      if (target || inspection.pageStories === 0 || inspection.unusableMediaStories > 0) {
        throw new Error(
          `No unambiguous Page-authored image post was found in Facebook JSON (${evidence})`,
        )
      }
      return {
        status: 'no-menu-post',
        detail: `read ${inspection.pageStories} Page post(s), none carrying an eligible menu image (${evidence})`,
      }
    }

    // Keep only identifiers from this feed snapshot. A later lookup must find
    // its own Page-authored attachment and timestamp, never reuse this image.
    const alternatives = target ? [] : inspection.candidates.slice(1)
      .map(({ postId, creationTime }) => ({ postId, creationTime }))

    async function downloadImage(imageUrl: string, referer: string) {
      const response = await context.request.get(imageUrl, {
        headers: { referer },
        timeout: 30_000,
      })
      if (!response.ok()) throw new Error(`Facebook image download failed with ${response.status()}`)
      const mimeType = response.headers()['content-type']?.split(';')[0] ?? 'image/jpeg'
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) {
        throw new Error(`Unsupported Facebook image type: ${mimeType}`)
      }
      return { image: await response.body(), mimeType }
    }

    // The feed can contain a larger viewer_image for the exact attachment even
    // when the attachment's photo_image is display-sized. Try it before a
    // separate viewer navigation, which can be restricted on hosted runners.
    const feedLarger = extractLargerFeedImage(jsonScripts, candidate)
    if (feedLarger) {
      try {
        const downloaded = await downloadImage(feedLarger.imageUrl, pageUrl)
        process.stdout.write(
          `Facebook image: ${feedLarger.width}x${feedLarger.height} feed photo variant ` +
          `(preview ${candidate.imageWidth}x${candidate.imageHeight}, ${downloaded.image.byteLength} bytes)\n`,
        )
        return { status: 'ready', candidate, alternatives, ...downloaded }
      } catch {
        process.stdout.write('Facebook larger feed photo CDN download failed; trying photo viewer\n')
      }
    }

    // The exact photo's viewer may expose a larger variant when the feed does
    // not. Match its numeric photo ID before using it, then fall back to the
    // attachment's display image if Facebook withholds both larger variants.
    if (candidate.photoId && candidate.imageWidth && candidate.imageHeight) {
      const photoUrl = candidate.photoUrl
        ?? `https://www.facebook.com/photo/?fbid=${candidate.photoId}`
      let viewerIssue = 'no matching larger image'
      try {
        const viewerResponse = await page.goto(photoUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 45_000,
        })
        if (viewerResponse?.ok()) {
          await page.waitForFunction(
            `Array.from(document.querySelectorAll('script[type="application/json"]')).some((script) => script.textContent?.includes('"currMedia"'))`,
            undefined,
            { timeout: 10_000 },
          ).catch(() => undefined)
          const viewerScripts = await page.locator('script[type="application/json"]').allTextContents()
          const larger = extractLargerViewerImage(viewerScripts, candidate)
          if (larger) {
            try {
              const downloaded = await downloadImage(larger.imageUrl, photoUrl)
              process.stdout.write(
                `Facebook image: ${larger.width}x${larger.height} photo viewer variant ` +
                `(feed ${candidate.imageWidth}x${candidate.imageHeight}, ${downloaded.image.byteLength} bytes)\n`,
              )
              return { status: 'ready', candidate, alternatives, ...downloaded }
            } catch {
              viewerIssue = 'larger CDN download failed'
            }
          } else {
            viewerIssue = `no matching larger image in ${viewerScripts.length} JSON scripts`
          }
        } else {
          viewerIssue = `viewer HTTP ${viewerResponse?.status() ?? 'no response'}`
        }
      } catch {
        // A viewer navigation or layout failure must not prevent the
        // established feed-image path from importing a public menu.
        viewerIssue = 'viewer navigation failed'
      }
      const photoLinkKind = candidate.photoUrl ? 'attachment link' : 'constructed link'
      process.stdout.write(`Facebook photo viewer fallback (${photoLinkKind}): ${viewerIssue}\n`)
    } else {
      process.stdout.write('Facebook photo viewer fallback: feed record lacks photo ID or dimensions\n')
    }

    const downloaded = await downloadImage(candidate.imageUrl, pageUrl)
    const feedDimensions = candidate.imageWidth && candidate.imageHeight
      ? `${candidate.imageWidth}x${candidate.imageHeight}`
      : 'unknown dimensions'
    process.stdout.write(
      `Facebook image: ${feedDimensions} feed variant (${downloaded.image.byteLength} bytes)\n`,
    )
    return { status: 'ready', candidate, alternatives, ...downloaded }
  } finally {
    await browser.close()
  }
}
