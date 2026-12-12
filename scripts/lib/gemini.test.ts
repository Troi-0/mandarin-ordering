import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { menuSchema } from '../../src/lib/menu-schema.ts'
import {
  assertFreeGeminiConfig,
  buildGeminiImagePart,
  comparePriceBenchmark,
  compareTranscriptData,
  compareTranscriptions,
  createProductionGeminiSession,
  extractedMenuSchema,
  GEMINI_BENCHMARK_CONFIGS,
  generateJson,
  GeminiHttpError,
  normalizeTranscription,
  PRODUCTION_GEMINI_CONFIG,
  PRODUCTION_GEMINI_CONFIGS,
  PRODUCTION_GEMINI_RETRY_DELAYS_MS,
  resolveMenu,
  type ExtractedMenu,
} from './gemini.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function geminiJson(text: string): Response {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
  }), { status: 200 })
}

function quotaResponse(quotaId: string, quotaValue: string): Response {
  return new Response(JSON.stringify({
    error: { details: [{ violations: [{ quotaId, quotaValue }] }] },
  }), { status: 429 })
}

function capturedStdout(): () => string {
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  return () => write.mock.calls.map(([chunk]) => String(chunk)).join('')
}

async function humanVerifiedTranscript(): Promise<ExtractedMenu> {
  const menu = menuSchema.parse(
    JSON.parse(await readFile('data/menus/2026-08-24.json', 'utf8')),
  )
  return extractedMenuSchema.parse({
    uncertain: false,
    uncertaintyNotes: [],
    menuKind: 'daily-lunch',
    heading: 'ОБЕДНО МЕНЮ',
    categories: menu.categories.map((category) => ({
      name: category.name,
      items: category.items.map((item) => ({
        name: item.name,
        portion: item.portion ?? null,
        priceCents: item.priceCents,
        uncertain: false,
      })),
    })),
  })
}

describe('blind Gemini transcription comparison', () => {
  it('places the original image bytes in the production payload without resizing', () => {
    const image = new Uint8Array([0xff, 0xd8, 0x12, 0x34, 0xff, 0xd9])
    const part = buildGeminiImagePart(image, 'image/jpeg')

    expect(Buffer.from(part.inlineData.data, 'base64')).toEqual(Buffer.from(image))
    expect(part.inlineData.mimeType).toBe('image/jpeg')
    expect(part.mediaResolution).toEqual({ level: 'MEDIA_RESOLUTION_HIGH' })
  })

  it('falls back through 3.7 and 3.6 only after a model exhausts transient HTTP errors', async () => {
    const session = createProductionGeminiSession()
    const attempted: string[] = []

    const extraction = await session.run(async (config) => {
      attempted.push(`extract:${config.model}`)
      if (config.model === 'gemini-3.8-flash') throw new GeminiHttpError(503, 'high demand')
      return 'extracted'
    })
    const verification = await session.run(async (config) => {
      attempted.push(`verify:${config.model}`)
      if (config.model === 'gemini-3.7-flash') throw new GeminiHttpError(429, 'quota')
      return 'verified'
    })
    const resolution = await session.run(async (config) => {
      attempted.push(`resolve:${config.model}`)
      return 'resolved'
    })

    expect(attempted).toEqual([
      'extract:gemini-3.8-flash',
      'extract:gemini-3.7-flash',
      'verify:gemini-3.7-flash',
      'verify:gemini-3.6-flash',
      'resolve:gemini-3.6-flash',
    ])
    expect([extraction, verification, resolution]).toEqual([
      { value: 'extracted', model: 'gemini-3.7-flash' },
      { value: 'verified', model: 'gemini-3.6-flash' },
      { value: 'resolved', model: 'gemini-3.6-flash' },
    ])
  })

  it('stops after 3.6 and never falls back on permanent or malformed responses', async () => {
    const attempted: string[] = []
    const session = createProductionGeminiSession()
    await expect(session.run(async (config) => {
      attempted.push(config.model)
      throw new GeminiHttpError(503, 'high demand')
    })).rejects.toThrow('Free Gemini request failed (503)')
    expect(attempted).toEqual(PRODUCTION_GEMINI_CONFIGS.map((config) => config.model))

    const permanentAttempted: string[] = []
    const permanentSession = createProductionGeminiSession()
    await expect(permanentSession.run(async (config) => {
      permanentAttempted.push(config.model)
      throw new GeminiHttpError(400, 'invalid request')
    })).rejects.toThrow('Free Gemini request failed (400)')
    expect(permanentAttempted).toEqual(['gemini-3.8-flash'])

    await expect(createProductionGeminiSession().run(async () => {
      throw new SyntaxError('invalid JSON')
    })).rejects.toThrow('invalid JSON')
  })

  it('sends model-specific request shapes when the API returns persistent 503s', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('high demand', { status: 503 }))
      .mockResolvedValueOnce(new Response('high demand', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const session = createProductionGeminiSession()
    const result = await session.run((config) => generateJson(
      'read menu',
      new Uint8Array([1]),
      'image/jpeg',
      {},
      config,
      { retryDelaysMs: [] },
    ))

    expect(result).toEqual({ value: { ok: true }, model: 'gemini-3.6-flash' })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining('/gemini-3.8-flash:generateContent'),
      expect.stringContaining('/gemini-3.7-flash:generateContent'),
      expect.stringContaining('/gemini-3.6-flash:generateContent'),
    ])
    const request37 = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(request37.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' })
    expect(request37.contents[0].parts[1].mediaResolution).toEqual({ level: 'MEDIA_RESOLUTION_HIGH' })
    const request36 = JSON.parse(String(fetchMock.mock.calls[2][1].body))
    expect(request36.generationConfig.temperature).toBe(0)
    expect(request36.generationConfig).not.toHaveProperty('thinkingConfig')
    expect(request36.contents[0].parts[1]).not.toHaveProperty('mediaResolution')
  })

  it('retries the production 3.8 configuration with bounded backoff and no model fallback', async () => {
    vi.useFakeTimers()
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    const result = generateJson('read menu', new Uint8Array([1, 2]), 'image/jpeg', {})
    await vi.runAllTimersAsync()

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(6)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toContain('/gemini-3.8-flash:generateContent')
      const request = JSON.parse(String(init.body))
      expect(request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' })
      expect(request.contents[0].parts[1].mediaResolution).toEqual({
        level: 'MEDIA_RESOLUTION_HIGH',
      })
      expect(request.generationConfig).not.toHaveProperty('temperature')
      expect(request.generationConfig).not.toHaveProperty('topP')
      expect(request.generationConfig).not.toHaveProperty('topK')
    }
  })

  it('allows up to 20 retries per model before falling back', async () => {
    vi.useFakeTimers()
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const fetchMock = vi.fn(async () => new Response('high demand', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)

    expect(PRODUCTION_GEMINI_RETRY_DELAYS_MS).toHaveLength(20)
    expect(PRODUCTION_GEMINI_RETRY_DELAYS_MS.slice(0, 5)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000,
    ])
    const result = generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {})
    const rejection = expect(result).rejects.toThrow('Free Gemini request failed (503)')
    await vi.runAllTimersAsync()
    await rejection

    expect(fetchMock).toHaveBeenCalledTimes(21)
  })

  it('skips remaining retries when Google explicitly reports a per-day quota', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      error: {
        details: [{
          violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
        }],
      },
    }), { status: 429 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {}))
      .rejects.toThrow('Free Gemini request failed (429)')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('continues retrying a short-window 429', async () => {
    vi.useFakeTimers()
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          details: [{
            violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }],
          }],
        },
      }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {})
    await vi.runAllTimersAsync()
    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('honors Retry-After when it is longer than the exponential delay', async () => {
    vi.useFakeTimers()
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('busy', {
        status: 503,
        headers: { 'retry-after': '30' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {})
    await vi.advanceTimersByTimeAsync(29_999)
    expect(fetchMock).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries transient network errors before succeeding', async () => {
    vi.useFakeTimers()
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('socket reset'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {})
    await vi.runAllTimersAsync()

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('falls back when a model exhausts its retries on a request timeout', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const stdout = capturedStdout()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('high demand', { status: 503 }))
      .mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      .mockResolvedValueOnce(geminiJson('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await createProductionGeminiSession().run((config) => generateJson(
      'read menu',
      new Uint8Array([1]),
      'image/jpeg',
      {},
      config,
      { retryDelaysMs: [0] },
    ))

    expect(result).toEqual({ value: { ok: true }, model: 'gemini-3.7-flash' })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining('/gemini-3.8-flash:generateContent'),
      expect.stringContaining('/gemini-3.8-flash:generateContent'),
      expect.stringContaining('/gemini-3.7-flash:generateContent'),
    ])
    expect(stdout()).toContain(
      'Gemini gemini-3.8-flash remained unavailable (request timeout); falling back to gemini-3.7-flash',
    )
  })

  it('does not fall back when the runner cannot reach Gemini at all', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(createProductionGeminiSession().run((config) => generateJson(
      'read menu',
      new Uint8Array([1]),
      'image/jpeg',
      {},
      config,
      { retryDelaysMs: [] },
    ))).rejects.toThrow('Free Gemini request failed after transient network errors')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('logs which quota a 429 hit when retrying and when falling back', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const stdout = capturedStdout()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quotaResponse('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '5'))
      .mockResolvedValueOnce(quotaResponse('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '20'))
      .mockResolvedValueOnce(geminiJson('{"ok":true}'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await createProductionGeminiSession().run((config) => generateJson(
      'read menu',
      new Uint8Array([1]),
      'image/jpeg',
      {},
      config,
      { retryDelaysMs: [0, 0] },
    ))

    expect(result.model).toBe('gemini-3.7-flash')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(stdout()).toContain(
      'Free Gemini request returned transient 429 '
        + '(quota GenerateRequestsPerMinutePerProjectPerModel-FreeTier limit 5); retrying in 0 ms',
    )
    expect(stdout()).toContain(
      'Gemini gemini-3.8-flash remained unavailable '
        + '(429, quota GenerateRequestsPerDayPerProjectPerModel-FreeTier limit 20); '
        + 'falling back to gemini-3.7-flash',
    )
  })

  it('keeps quota text from a 429 response to identifier characters', () => {
    const error = new GeminiHttpError(429, JSON.stringify({
      error: {
        details: [{
          violations: [{ quotaId: 'PerDay\n::error::injected', quotaValue: '20\n::warning::' }],
        }],
      },
    }))

    expect(error.quota).toBe('quota PerDayerrorinjected')
    expect(new GeminiHttpError(429, 'not json').quota).toBeUndefined()
    expect(new GeminiHttpError(503, 'high demand').quota).toBeUndefined()
  })

  it('does not retry permanent Gemini client errors', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn(async () => new Response('bad request', { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {}))
      .rejects.toThrow('Free Gemini request failed (400)')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('can fail fast in benchmarks without weakening production retry defaults', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn(async () => new Response('temporarily unavailable', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(generateJson(
      'read menu',
      new Uint8Array([1]),
      'image/jpeg',
      {},
      PRODUCTION_GEMINI_CONFIG,
      { retryDelaysMs: [] },
    )).rejects.toThrow('Free Gemini request failed (503)')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('sends explicit 3.8 thinking and high-resolution settings without deprecated sampling', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn(async (
      _input: string | URL | Request,
      _init?: RequestInit,
    ) => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const config = GEMINI_BENCHMARK_CONFIGS.find(
      (candidate) => candidate.id === 'gemini-3.8-medium-high',
    )
    if (!config) throw new Error('Expected 3.8 medium/high benchmark config')

    await generateJson('read menu', new Uint8Array([1, 2]), 'image/jpeg', {}, config)

    expect(String(fetchMock.mock.calls[0][0])).toContain('/gemini-3.8-flash:generateContent')
    const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(request.generationConfig).toMatchObject({
      thinkingConfig: { thinkingLevel: 'medium' },
    })
    expect(request.generationConfig).not.toHaveProperty('mediaResolution')
    expect(request.generationConfig).not.toHaveProperty('temperature')
    expect(request.generationConfig).not.toHaveProperty('topP')
    expect(request.generationConfig).not.toHaveProperty('topK')
    expect(request.contents[0].parts[1].mediaResolution).toEqual({
      level: 'MEDIA_RESOLUTION_HIGH',
    })
  })

  it('places ultra-high media resolution on the image part', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const fetchMock = vi.fn(async (
      _input: string | URL | Request,
      _init?: RequestInit,
    ) => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const config = GEMINI_BENCHMARK_CONFIGS.find(
      (candidate) => candidate.id === 'gemini-3.8-low-ultra-high',
    )
    if (!config) throw new Error('Expected 3.8 low/ultra-high benchmark config')

    await generateJson('read menu', new Uint8Array([1]), 'image/jpeg', {}, config)

    const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(request.generationConfig).toMatchObject({
      thinkingConfig: { thinkingLevel: 'low' },
    })
    expect(request.generationConfig).not.toHaveProperty('mediaResolution')
    expect(request.contents[0].parts[1].mediaResolution).toEqual({
      level: 'MEDIA_RESOLUTION_ULTRA_HIGH',
    })
  })

  it('keeps focused re-inspection independent from disputed candidate values', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    const transcript = await humanVerifiedTranscript()
    const fetchMock = vi.fn(async (
      _input: string | URL | Request,
      _init?: RequestInit,
    ) => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(transcript) }] } }],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await resolveMenu(new Uint8Array([1]), 'image/jpeg')

    const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    const prompt = String(request.contents[0].parts[0].text)
    expect(prompt).toContain('final independent close inspection')
    expect(prompt).not.toContain('1.79')
    expect(prompt).not.toContain('179')
  })

  it('keeps every benchmark on an exact free-only model configuration', () => {
    expect(GEMINI_BENCHMARK_CONFIGS.map((config) => config.id)).toHaveLength(6)
    expect(new Set(GEMINI_BENCHMARK_CONFIGS.map((config) => config.id)).size).toBe(6)
    expect(GEMINI_BENCHMARK_CONFIGS.find((config) => config.id === 'gemini-3.6-control'))
      .toEqual({ id: 'gemini-3.6-control', model: 'gemini-3.6-flash', temperature: 0 })
    expect(GEMINI_BENCHMARK_CONFIGS.find((config) => config.id === 'gemini-3.8-low-high'))
      .toBe(PRODUCTION_GEMINI_CONFIG)
    expect(PRODUCTION_GEMINI_CONFIGS.map((config) => config.model)).toEqual([
      'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash',
    ])
    for (const config of GEMINI_BENCHMARK_CONFIGS) {
      expect(() => assertFreeGeminiConfig(config)).not.toThrow()
      expect(config.model).not.toContain('latest')
    }
    expect(() => assertFreeGeminiConfig({
      id: 'unsafe',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'low',
      mediaResolution: 'high',
      temperature: 0,
    })).toThrow('deprecated sampling parameters')
  })

  it('normalizes printed gram abbreviations before comparison and publication', async () => {
    const transcript = await humanVerifiedTranscript()
    transcript.categories[1].items[0].portion = '350гр.'

    expect(normalizeTranscription(transcript).categories[1].items[0].portion).toBe('350 г')
  })

  it('normalizes millilitres, pieces, whitespace, and decimal gram portions', async () => {
    const transcript = await humanVerifiedTranscript()
    const items = transcript.categories[0].items
    items[0].portion = ' 350   мл. '
    items[1].portion = '2бр'
    items[2].portion = '0,5 гр.'

    const normalized = normalizeTranscription(transcript)
    expect(normalized.categories[0].items.slice(0, 3).map((item) => item.portion)).toEqual([
      '350 мл',
      '2 бр.',
      '0,5 г',
    ])
  })

  it('enforces integer-cent price limits in model output', async () => {
    const transcript = await humanVerifiedTranscript()
    transcript.categories[0].items[0].priceCents = 0
    expect(extractedMenuSchema.safeParse(transcript).success).toBe(false)
    transcript.categories[0].items[0].priceCents = 10_001
    expect(extractedMenuSchema.safeParse(transcript).success).toBe(false)
    transcript.categories[0].items[0].priceCents = 270.5
    expect(extractedMenuSchema.safeParse(transcript).success).toBe(false)
  })

  it('approves exact independent agreement across the human-verified 43-item menu', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)

    expect(extracted.categories.flatMap((category) => category.items)).toHaveLength(43)
    expect(compareTranscriptions(extracted, verificationTranscript)).toEqual({
      approved: true,
      uncertain: false,
      issues: [],
    })
  })

  it('approves identical categories returned in a different order', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories.reverse()
    verificationTranscript.categories[0].name = verificationTranscript.categories[0].name
      .toLocaleUpperCase('bg-BG')

    expect(compareTranscriptions(extracted, verificationTranscript)).toEqual({
      approved: true,
      uncertain: false,
      issues: [],
    })
  })

  it('still rejects item disagreements after categories are reordered', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories.reverse()
    const grill = verificationTranscript.categories.find((category) => category.name === 'Скара')
    if (!grill) throw new Error('Expected the human-verified fixture to contain Скара')
    grill.items[0].priceCents += 1

    expect(compareTranscriptions(extracted, verificationTranscript)).toMatchObject({
      approved: false,
      uncertain: false,
      issues: [{
        category: 'Скара',
        field: 'price',
      }],
    })
  })

  it('checks every price position in the 43-item transcript', async () => {
    const extracted = await humanVerifiedTranscript()
    let checkedPrices = 0

    for (let categoryIndex = 0; categoryIndex < extracted.categories.length; categoryIndex += 1) {
      for (let itemIndex = 0; itemIndex < extracted.categories[categoryIndex].items.length; itemIndex += 1) {
        const verificationTranscript = structuredClone(extracted)
        verificationTranscript.categories[categoryIndex].items[itemIndex].priceCents += 1
        const result = compareTranscriptions(extracted, verificationTranscript)

        expect(result.approved).toBe(false)
        expect(result.issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ field: 'price' }),
        ]))
        checkedPrices += 1
      }
    }

    expect(checkedPrices).toBe(43)
  })

  it('matches category names after Bulgarian casing and whitespace normalization', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories[0].name = `  ${verificationTranscript.categories[0].name.toLocaleLowerCase('bg-BG')}  `

    expect(compareTranscriptions(extracted, verificationTranscript)).toMatchObject({
      approved: true,
      issues: [],
    })
  })

  it('rejects missing and duplicate categories without pairing their prices unsafely', async () => {
    const extracted = await humanVerifiedTranscript()
    const missingCategory = structuredClone(extracted)
    missingCategory.categories.pop()
    const missingResult = compareTranscriptions(extracted, missingCategory)
    expect(missingResult.approved).toBe(false)
    expect(missingResult.issues.some((issue) => issue.field === 'category')).toBe(true)

    const duplicateCategory = structuredClone(extracted)
    duplicateCategory.categories.push(structuredClone(duplicateCategory.categories[0]))
    const duplicateResult = compareTranscriptions(extracted, duplicateCategory)
    expect(duplicateResult.approved).toBe(false)
    expect(duplicateResult.issues.some((issue) => issue.explanation.includes('appears 2 times'))).toBe(true)
  })

  it('rejects a missing item instead of comparing the following price against it', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories[0].items.splice(1, 1)

    const result = compareTranscriptions(extracted, verificationTranscript)
    expect(result.approved).toBe(false)
    expect(result.issues.some((issue) => ['missing-item', 'extra-item'].includes(issue.field))).toBe(true)
  })

  it('ignores item-name differences but rejects portion and price disagreements', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories[1].items[1].name =
      'Късчета от пилешко филе с териаки сос, с гарнитура ориз'
    verificationTranscript.categories[1].items[4].name =
      'Телешки кюфтета на скара /2 бр./, с ½ пърленка, тирокафтери и гарнитура'
    verificationTranscript.categories[4].items[0].priceCents = 130
    verificationTranscript.categories[5].items[1].name =
      'Сала Капрезе с моцарела и песто 300гр/единично опакована/'
    verificationTranscript.categories[5].items[1].portion = null

    const result = compareTranscriptions(extracted, verificationTranscript)

    expect(result.approved).toBe(false)
    expect(result.uncertain).toBe(false)
    expect(result.issues.map((issue) => issue.field)).toEqual([
      'price',
      'portion',
    ])
  })

  it('approves name-only spelling and whitespace disagreements when numeric structure agrees', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories[1].items[4].name =
      'Телешки кюфтета не скара /2бр/, с ½ пърленка, тирокафтери и гарнитура'
    verificationTranscript.categories[5].items[1].name =
      'Сала Капрезе с моцарела и песто/единично опакована/'

    expect(compareTranscriptions(extracted, verificationTranscript)).toEqual({
      approved: true,
      uncertain: false,
      issues: [],
    })
  })

  it('rejects uncertainty even when both transcripts otherwise agree', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.uncertain = true
    verificationTranscript.uncertaintyNotes = ['Последната цена не се чете ясно.']

    expect(compareTranscriptions(extracted, verificationTranscript)).toMatchObject({
      approved: false,
      uncertain: true,
      issues: [],
    })
  })

  it('rejects uncertainty attached to a single item even without a global note', async () => {
    const extracted = await humanVerifiedTranscript()
    const verificationTranscript = structuredClone(extracted)
    verificationTranscript.categories[2].items[0].uncertain = true

    expect(compareTranscriptions(extracted, verificationTranscript)).toMatchObject({
      approved: false,
      uncertain: true,
      issues: [],
    })
  })

  it('uses uncertainty-free data equality only for focused consensus matching', async () => {
    const extracted = await humanVerifiedTranscript()
    const uncertainMatch = structuredClone(extracted)
    uncertainMatch.uncertain = true
    uncertainMatch.uncertaintyNotes = ['Artwork crosses one line.']
    uncertainMatch.categories[0].items[0].uncertain = true

    expect(compareTranscriptData(extracted, uncertainMatch)).toEqual({
      approved: true,
      uncertain: false,
      issues: [],
    })

    uncertainMatch.categories[0].items[0].priceCents += 1
    expect(compareTranscriptData(extracted, uncertainMatch)).toMatchObject({
      approved: false,
      issues: [expect.objectContaining({ field: 'price' })],
    })
  })

  it('keeps the human benchmark price-focused across reordered and display-normalized names', async () => {
    const humanReference = await humanVerifiedTranscript()
    const extracted = structuredClone(humanReference)
    extracted.categories.reverse()
    const desserts = extracted.categories.find((category) => category.name === 'Десерти')
    const salads = extracted.categories.find((category) => category.name === 'Салати')
    if (!desserts || !salads) throw new Error('Expected dessert and salad categories')
    desserts.name = 'ДЕСЕРТ'
    salads.items[1].name = salads.items[1].name.replace(' /', '/')

    expect(comparePriceBenchmark(extracted, humanReference)).toEqual({
      approved: true,
      uncertain: false,
      issues: [],
    })
  })

  it('rejects any human-benchmark price, portion, structure, or uncertainty change', async () => {
    const humanReference = await humanVerifiedTranscript()
    const wrongPrice = structuredClone(humanReference)
    wrongPrice.categories[0].items[0].priceCents += 1
    expect(comparePriceBenchmark(wrongPrice, humanReference)).toMatchObject({
      approved: false,
      issues: [expect.objectContaining({ field: 'price' })],
    })

    const wrongPortion = structuredClone(humanReference)
    wrongPortion.categories[0].items[0].portion = '300 мл'
    expect(comparePriceBenchmark(wrongPortion, humanReference)).toMatchObject({
      approved: false,
      issues: [expect.objectContaining({ field: 'portion' })],
    })

    const missingItem = structuredClone(humanReference)
    missingItem.categories[0].items.pop()
    expect(comparePriceBenchmark(missingItem, humanReference)).toMatchObject({
      approved: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ field: expect.stringMatching(/^(missing|extra)-item$/) }),
      ]),
    })

    const uncertain = structuredClone(humanReference)
    uncertain.categories[0].items[0].uncertain = true
    expect(comparePriceBenchmark(uncertain, humanReference)).toMatchObject({
      approved: false,
      uncertain: true,
    })
  })
})
