import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fetchFacebookMenu, type FacebookPostTarget } from './facebook.ts'
import {
  comparePriceBenchmark,
  compareTranscriptData,
  compareTranscriptions,
  createProductionGeminiSession,
  extractMenu,
  resolveMenu,
  transcriptionHasUncertainty,
  verifyMenu,
  type ExtractedMenu,
  type FreeGeminiModel,
  type Verification,
} from './gemini.ts'
import {
  imageSha256,
  menuFromExtraction,
  reviewMenuFromExtraction,
} from './menu-build.ts'
import { sofiaDate } from '../../src/lib/date.ts'
import {
  assertMenuInvariants,
  FACEBOOK_PAGE_URL,
  menuPublicationSchema,
  menuSchema,
  type Menu,
} from '../../src/lib/menu-schema.ts'

type FacebookResult = Awaited<ReturnType<typeof fetchFacebookMenu>>

interface MenuImporterOptions {
  root: string
  dryRun: boolean
  reportPath?: string
  now?: () => Date
  fetchFacebook?: (target?: FacebookPostTarget) => Promise<FacebookResult>
  extract?: typeof extractMenu
  verify?: typeof verifyMenu
  resolve?: typeof resolveMenu
}

interface ProcessImageOptions {
  image: Uint8Array
  mimeType: string
  date: string
  sourcePostId: string
  sourcePostUrl: string
  publishedAt: string
  method: 'facebook' | 'manual'
  benchmarkReference?: Menu
}

interface ResolutionEvidence {
  transcript?: ExtractedMenu
  certain: boolean
  agreesWithExtraction: boolean
  agreesWithVerification: boolean
  error?: string
}

interface ModelEvidence {
  extraction: FreeGeminiModel
  verification: FreeGeminiModel
  resolution?: FreeGeminiModel
}

export function referenceTranscript(reference: Menu): ExtractedMenu {
  return {
    uncertain: false,
    uncertaintyNotes: [],
    menuKind: 'daily-lunch',
    heading: 'ОБЕДНО МЕНЮ',
    categories: reference.categories.map((category) => ({
      name: category.name,
      items: category.items.map((item) => ({
        name: item.name,
        portion: item.portion ?? null,
        priceCents: item.priceCents,
        uncertain: false,
      })),
    })),
  }
}

// Check the transcribed title independently of the model's classification.
// The restaurant prints dates like "ОБЕДНО МЕНЮ 24.08.26г".
export function isDailyLunch(transcript: ExtractedMenu, date: string): boolean {
  if (transcript.menuKind !== 'daily-lunch') return false
  const heading = transcript.heading.trim().replace(/\s+/gu, ' ').replace(/\s*([./-])\s*/gu, '$1')
  const match = /^обедно меню(?:\s*[-–—:]?\s*(?:за )?(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})\s*г?\.?)?$/iu.exec(heading)
  if (!match) return false
  if (!match[1]) return true
  const [, day, month, year] = match
  return date === [year.length === 2 ? '20' + year : year, month.padStart(2, '0'), day.padStart(2, '0')].join('-')
}

export function createMenuImporter(options: MenuImporterOptions) {
  const now = options.now ?? (() => new Date())
  const facebookFetcher = options.fetchFacebook ?? fetchFacebookMenu
  const extract = options.extract ?? extractMenu
  const verify = options.verify ?? verifyMenu
  const resolve = options.resolve ?? resolveMenu

  function reportPath(): string {
    if (!options.reportPath) {
      throw new Error('IMPORT_REPORT_PATH is required when IMPORT_DRY_RUN=true')
    }
    return path.resolve(options.reportPath)
  }

  async function writeDraft(
    source: ProcessImageOptions,
    extracted: ExtractedMenu,
    verificationTranscript: ExtractedMenu,
    verification: Verification,
    models: ModelEvidence,
    benchmark?: Verification,
    resolution?: ResolutionEvidence,
  ): Promise<void> {
    const outputPath = options.dryRun
      ? reportPath()
      : path.join(options.root, 'data', 'review', `${source.date}.json`)
    const editableMenu = reviewMenuFromExtraction({
      ...source,
      extracted,
      extractionModel: models.extraction,
    })
    await mkdir(path.dirname(outputPath), { recursive: true })
    await writeFile(
      outputPath,
      `${JSON.stringify({
        status: 'rejected',
        date: source.date,
        editableMenu,
        extracted,
        verificationTranscript,
        verification,
        models,
        ...(benchmark ? { benchmark } : {}),
        ...(resolution ? { resolution } : {}),
      }, null, 2)}\n`,
    )
  }

  async function writeApprovedDryRun(
    menu: Menu,
    extracted: ExtractedMenu,
    verificationTranscript: ExtractedMenu,
    verification: Verification,
    models: ModelEvidence,
    benchmark?: Verification,
    initialVerification?: Verification,
    resolution?: ResolutionEvidence,
  ): Promise<void> {
    const outputPath = reportPath()
    await mkdir(path.dirname(outputPath), { recursive: true })
    await writeFile(
      outputPath,
      `${JSON.stringify({
        status: 'approved',
        menu,
        extracted,
        verificationTranscript,
        verification,
        models,
        ...(benchmark ? { benchmark } : {}),
        ...(initialVerification ? { initialVerification } : {}),
        ...(resolution ? { resolution } : {}),
      }, null, 2)}\n`,
    )
  }

  async function publishMenu(menu: Menu): Promise<boolean> {
    const currentPath = path.join(options.root, 'data', 'current-menu.json')
    const archivePath = path.join(options.root, 'data', 'menus', `${menu.date}.json`)
    try {
      const previous = JSON.parse(await readFile(currentPath, 'utf8')) as unknown
      const parsed = menuPublicationSchema.safeParse(previous)
      if (parsed.success && parsed.data.status === 'ready') {
        const priorFingerprint = JSON.stringify({
          date: parsed.data.menu.date,
          source: parsed.data.menu.source,
          categories: parsed.data.menu.categories,
        })
        const nextFingerprint = JSON.stringify({
          date: menu.date,
          source: menu.source,
          categories: menu.categories,
        })
        if (priorFingerprint === nextFingerprint) return false
      }
    } catch { /* first import */ }

    const nextCurrent = `${JSON.stringify({ status: 'ready', menu }, null, 2)}\n`
    await mkdir(path.dirname(archivePath), { recursive: true })
    await writeFile(archivePath, `${JSON.stringify(menu, null, 2)}\n`)
    await writeFile(currentPath, nextCurrent)
    return true
  }

  async function processImage(
    source: ProcessImageOptions,
    geminiSession = createProductionGeminiSession(),
    hasAlternative = false,
  ): Promise<'no-menu-post' | 'published' | 'unchanged' | 'dry-run'> {
    const expectedDate = source.benchmarkReference?.date ?? sofiaDate(now())
    if (source.date !== expectedDate) {
      throw new Error(`Fail-closed date check: source is ${source.date}, expected ${expectedDate}`)
    }
    const extractionPass = await geminiSession.run((config) => extract(source.image, source.mimeType, config))
    const verificationPass = await geminiSession.run((config) => verify(source.image, source.mimeType, config))
    const extracted = extractionPass.value
    const verificationTranscript = verificationPass.value
    const models: ModelEvidence = {
      extraction: extractionPass.model,
      verification: verificationPass.model,
    }
    // Price consensus must never overrule a failed classification.
    if (!isDailyLunch(extracted, source.date) || !isDailyLunch(verificationTranscript, source.date)) {
      if (source.method === 'facebook' && (!options.dryRun || hasAlternative)
        && extracted.menuKind === 'other' && verificationTranscript.menuKind === 'other'
        && !transcriptionHasUncertainty(extracted) && !transcriptionHasUncertainty(verificationTranscript)) {
        process.stdout.write('Both passes identified a non-lunch Facebook post. Skipping this photo.\n')
        return 'no-menu-post'
      }
      await writeDraft(source, extracted, verificationTranscript, {
        approved: false,
        uncertain: true,
        issues: [{
          category: '', item: '', field: 'menuKind',
          explanation: 'Both readings must identify an ordinary daily lunch with a matching title and date.',
        }],
      }, models)
      throw new Error('Daily lunch classification failed. Saved for manual review.')
    }
    const initialVerification = compareTranscriptions(extracted, verificationTranscript)
    const benchmarkTranscript = source.benchmarkReference
      ? referenceTranscript(source.benchmarkReference)
      : undefined
    const benchmark = benchmarkTranscript
      ? comparePriceBenchmark(extracted, benchmarkTranscript)
      : undefined
    let approvedTranscript = extracted
    let approvedModel = extractionPass.model
    let confirmingModel = verificationPass.model
    let verification = initialVerification
    let resolution: ResolutionEvidence | undefined
    let usedFocusedConsensus = false

    if (!initialVerification.approved && !benchmark) {
      try {
        const resolutionPass = await geminiSession.run((config) => resolve(source.image, source.mimeType, config))
        const transcript = resolutionPass.value
        models.resolution = resolutionPass.model
        resolution = {
          transcript,
          certain: isDailyLunch(transcript, source.date) && !transcriptionHasUncertainty(transcript),
          agreesWithExtraction: compareTranscriptData(transcript, extracted).approved,
          agreesWithVerification: compareTranscriptData(transcript, verificationTranscript).approved,
        }
        if (
          resolution.certain
          && (resolution.agreesWithExtraction || resolution.agreesWithVerification)
        ) {
          approvedTranscript = transcript
          approvedModel = resolutionPass.model
          confirmingModel = resolution.agreesWithExtraction
            ? extractionPass.model
            : verificationPass.model
          verification = { approved: true, uncertain: false, issues: [] }
          usedFocusedConsensus = true
          process.stdout.write('Focused re-inspection reached two-pass menu consensus\n')
        }
      } catch {
        resolution = {
          certain: false,
          agreesWithExtraction: false,
          agreesWithVerification: false,
          error: 'Focused re-inspection request failed',
        }
      }
    }

    if (!verification.approved || (benchmark && !benchmark.approved)) {
      await writeDraft(
        source,
        extracted,
        verificationTranscript,
        initialVerification,
        models,
        benchmark,
        resolution,
      )
      throw new Error(
        options.dryRun
          ? `Dry run requires manual review; report saved for ${source.date}`
          : `Menu requires manual review; draft saved for ${source.date}`,
      )
    }
    const menu = menuFromExtraction({
      ...source,
      extracted: approvedTranscript,
      extractionModel: approvedModel,
      verificationModel: confirmingModel,
      verificationMethod: usedFocusedConsensus ? 'focused-consensus' : 'blind-transcription',
    })
    if (options.dryRun) {
      await writeApprovedDryRun(
        menu,
        extracted,
        verificationTranscript,
        verification,
        models,
        benchmark,
        usedFocusedConsensus ? initialVerification : undefined,
        resolution,
      )
      const itemCount = menu.categories.reduce((count, category) => count + category.items.length, 0)
      process.stdout.write(
        `Dry run approved ${menu.date}: ${menu.categories.length} categories, ${itemCount} items; nothing published\n`,
      )
      return 'dry-run'
    }
    // A long retry sequence can outlive the source's Sofia service day.
    if (source.date !== sofiaDate(now())) throw new Error('Menu expired during verification')
    const changed = await publishMenu(menu)
    process.stdout.write(changed ? `Published ${menu.date}\n` : `Menu ${menu.date} is unchanged\n`)
    return changed ? 'published' : 'unchanged'
  }

  async function loadBenchmarkReference(repositoryPath?: string): Promise<Menu | undefined> {
    const requestedPath = repositoryPath?.trim()
    if (!requestedPath) return undefined
    if (!options.dryRun) {
      throw new Error('IMPORT_BENCHMARK_MENU is allowed only when IMPORT_DRY_RUN=true')
    }
    if (!/^data\/menus\/\d{4}-\d{2}-\d{2}\.json$/.test(requestedPath)) {
      throw new Error('Benchmark reference must be data/menus/YYYY-MM-DD.json')
    }
    const reference = menuSchema.parse(
      JSON.parse(await readFile(path.resolve(options.root, requestedPath), 'utf8')),
    )
    assertMenuInvariants(reference)
    if (!reference.validation.extractedBy.startsWith('human-verified')) {
      throw new Error('Benchmark reference must be marked as human-verified')
    }
    return reference
  }

  async function hasValidCurrentMenuForToday(): Promise<boolean> {
    try {
      const parsed = menuPublicationSchema.safeParse(
        JSON.parse(
          await readFile(path.join(options.root, 'data', 'current-menu.json'), 'utf8'),
        ),
      )
      if (!parsed.success || parsed.data.status !== 'ready') return false
      assertMenuInvariants(parsed.data.menu)
      return parsed.data.menu.date === sofiaDate(now())
    } catch {
      return false
    }
  }

  async function runFacebook(
    benchmarkPath?: string,
    benchmarkImagePath?: string,
  ): Promise<'skipped' | 'no-menu-post' | 'published' | 'unchanged' | 'dry-run'> {
    const benchmarkReference = await loadBenchmarkReference(benchmarkPath)
    const requestedBenchmarkImage = benchmarkImagePath?.trim()
    if (requestedBenchmarkImage) {
      if (!benchmarkReference) {
        throw new Error('A benchmark image requires IMPORT_BENCHMARK_MENU')
      }
      const match = requestedBenchmarkImage.match(
        /^test-fixtures\/facebook\/(\d{4}-\d{2}-\d{2})\.(jpg|jpeg|png|webp)$/,
      )
      if (!match || match[1] !== benchmarkReference.date) {
        throw new Error(
          'Benchmark image must be test-fixtures/facebook/YYYY-MM-DD.ext and match the reference date',
        )
      }
      const extension = match[2]
      const mimeType = extension === 'png'
        ? 'image/png'
        : extension === 'webp'
          ? 'image/webp'
          : 'image/jpeg'
      const image = await readFile(path.resolve(options.root, requestedBenchmarkImage))
      if (image.byteLength > 8 * 1024 * 1024) {
        throw new Error('Benchmark image exceeds the 8 MB limit')
      }
      return processImage({
        image,
        mimeType,
        date: benchmarkReference.date,
        sourcePostId: benchmarkReference.source.postId,
        sourcePostUrl: benchmarkReference.source.postUrl,
        publishedAt: benchmarkReference.source.publishedAt,
        method: 'facebook',
        benchmarkReference,
      })
    }
    if (!options.dryRun && await hasValidCurrentMenuForToday()) {
      process.stdout.write(`Today's menu (${sofiaDate(now())}) is already ready; skipping import\n`)
      return 'skipped'
    }

    let result = await facebookFetcher(
      benchmarkReference
        ? {
            postId: benchmarkReference.source.postId,
            creationTime: Math.floor(
              new Date(benchmarkReference.source.publishedAt).getTime() / 1_000,
            ),
          }
        : undefined,
    )
    if (result.status === 'no-menu-post') {
      process.stdout.write(
        `No Facebook menu post for ${sofiaDate(now())}; nothing was published (${result.detail})\n`,
      )
      return 'no-menu-post'
    }

    const date = sofiaDate(new Date(result.candidate.creationTime * 1_000))
    if (!benchmarkReference && date !== sofiaDate(now())) {
      process.stdout.write(
        `No Facebook menu post for ${sofiaDate(now())}; newest Page image post ${result.candidate.postId} is from ${date}\n`,
      )
      return 'no-menu-post'
    }

    // Only a definite non-lunch classification can advance to an earlier
    // same-day post. Disagreements, failed verification and benchmarks stop.
    const alternatives = benchmarkReference ? [] : (result.alternatives ?? [])
      .filter((post) => sofiaDate(new Date(post.creationTime * 1_000)) === date)
    const session = createProductionGeminiSession()
    for (;;) {
      const { candidate, image, mimeType } = result
      const outcome = await processImage({
        image,
        mimeType,
        date,
        sourcePostId: candidate.postId,
        sourcePostUrl: candidate.postUrl,
        publishedAt: new Date(candidate.creationTime * 1_000).toISOString(),
        method: 'facebook',
        benchmarkReference,
      }, session, alternatives.length > 0)
      if (outcome !== 'no-menu-post') return outcome
      const next = alternatives.shift()
      if (!next) return outcome
      // Only a trusted historical benchmark may use permalink metadata.
      result = await facebookFetcher({ postId: next.postId })
      if (result.status !== 'ready' || result.candidate.postId !== next.postId
        || result.candidate.creationTime !== next.creationTime) {
        throw new Error('Facebook post changed during menu selection')
      }
    }
  }

  async function runManual(fileArgument?: string): Promise<'no-menu-post' | 'published' | 'unchanged' | 'dry-run'> {
    if (!fileArgument) {
      throw new Error('Usage: npm run import:manual -- manual-inbox/YYYY-MM-DD.png')
    }
    const filePath = path.resolve(options.root, fileArgument)
    const manualRoot = path.join(options.root, 'manual-inbox')
    if (!filePath.startsWith(`${manualRoot}${path.sep}`)) {
      throw new Error('Manual image must be inside manual-inbox/')
    }
    const extension = path.extname(filePath).toLowerCase()
    const mimeTypes: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
    }
    const mimeType = mimeTypes[extension]
    if (!mimeType) throw new Error(`Manual image must be PNG, JPEG, or WebP: ${filePath}`)
    const date = path.basename(filePath, extension)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error('Manual image filename must be YYYY-MM-DD.ext')
    }
    const image = await readFile(filePath)
    if (image.byteLength > 8 * 1024 * 1024) {
      throw new Error('Manual image exceeds the 8 MB limit')
    }
    const sha = imageSha256(image)
    return processImage({
      image,
      mimeType,
      date,
      sourcePostId: `manual-${sha.slice(0, 16)}`,
      sourcePostUrl: FACEBOOK_PAGE_URL,
      publishedAt: now().toISOString(),
      method: 'manual',
    })
  }

  return {
    hasValidCurrentMenuForToday,
    loadBenchmarkReference,
    processImage,
    publishMenu,
    runFacebook,
    runManual,
  }
}
