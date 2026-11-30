import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';
import jwt from 'jsonwebtoken';
// ESM이라 상대 경로 import에는 확장자가 필요하다. 빠지면 함수가 통째로 죽는다.
import { tabDisabledMessage } from '../feature-gate.js';
import { GoogleGenAI } from '@google/genai';
import { calcCostUsd } from '../../src/lib/pricing.js';
import { checkAccess } from '../../src/lib/accessGate.js';

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!
);

// GPT Image 기본값 (app_config 미설정/오류 시 fallback)
const DEFAULT_IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2';
const DEFAULT_IMAGE_QUALITY = process.env.OPENAI_IMAGE_QUALITY || 'high';
const ALLOWED_MODELS = [
  'gpt-image-2',
  'gpt-image-2-2026-04-21',
  'gpt-image-1.5',
  'gpt-image-1-mini',
  'gpt-image-1',
  'chatgpt-image-latest',
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
  'gemini-2.5-flash-image-preview',
];



// ── 관리자 전역 설정(app_config)을 짧게 캐시해서 매 이미지마다 DB 조회를 피한다 ──
const CONFIG_TTL_MS = 45_000;
let cachedConfig: { imageModel: string; imageQuality: string } | null = null;
let cacheExpiresAt = 0;

async function getImageConfig(): Promise<{ imageModel: string; imageQuality: string }> {
  const now = Date.now();
  if (cachedConfig && now < cacheExpiresAt) return cachedConfig;
  try {
    const { data, error } = await supabase
      .from('app_config')
      .select('key, value')
      .in('key', ['image_model', 'image_quality']);
    if (error) throw error;
    const map = Object.fromEntries((data || []).map((r) => [r.key, r.value]));
    const imageModel = ALLOWED_MODELS.includes(map.image_model) ? map.image_model : DEFAULT_IMAGE_MODEL;
    const imageQuality = ['low', 'medium', 'high'].includes(map.image_quality) ? map.image_quality : DEFAULT_IMAGE_QUALITY;
    cachedConfig = { imageModel, imageQuality };
    cacheExpiresAt = now + CONFIG_TTL_MS;
    return cachedConfig;
  } catch {
    // 테이블 미존재/DB 오류 → 마지막 캐시 또는 기본값으로 폴백 (이미지 생성은 절대 막지 않음)
    return cachedConfig || { imageModel: DEFAULT_IMAGE_MODEL, imageQuality: DEFAULT_IMAGE_QUALITY };
  }
}

// 앱의 9:16 / 1:1 비율을 OpenAI 지원 사이즈로 매핑
function mapSize(aspectRatio: string): string {
  switch (aspectRatio) {
    case '1:1':
      return '1024x1024';
    case '16:9':
      return '1536x1024';
    case '9:16':
    default:
      return '1024x1536';
  }
}

// 상세페이지/썸네일 공통 상업 사진 품질 키워드 (V2.1 프롬프트 규칙 기반)
const COMMERCIAL_QUALITY_KEYWORDS = [
  'photorealistic',
  'commercial product photography',
  'premium e-commerce visual',
  'natural lighting',
  'ultra realistic texture',
  'high-end advertising',
  'realistic shadows',
  'Korean e-commerce style',
  'high conversion design',
  'luxury branding',
].join(', ');

function parseDataUrl(input: string): { mime: string; buffer: Buffer } {
  const mime = input.startsWith('data:') ? input.split(';')[0].split(':')[1] : 'image/png';
  const base64Data = input.includes(',') ? input.split(',')[1] : input;
  return { mime: mime || 'image/png', buffer: Buffer.from(base64Data, 'base64') };
}

function isGeminiModel(model: string): boolean {
  return model.startsWith('gemini-');
}

function mapGeminiAspectRatio(aspectRatio: string): string {
  if (aspectRatio === '1:1') return '1:1';
  if (aspectRatio === '16:9') return '16:9';
  return '9:16';
}

function extractGeminiImages(data: any): string[] {
  return (data?.candidates?.[0]?.content?.parts || [])
    .map((part: any) => {
      const inlineData = part?.inlineData || part?.inline_data;
      if (!inlineData?.data) return '';
      return `data:${inlineData.mimeType || inlineData.mime_type || 'image/png'};base64,${inlineData.data}`;
    })
    .filter(Boolean);
}

export async function handleGenerateImage(req: VercelRequest, res: VercelResponse) {

  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: '인증이 필요합니다.' });

  let decoded: any;
  try {
    decoded = jwt.verify(auth.slice(7), process.env.JWT_SECRET!);
  } catch {
    return res.status(401).json({ error: '유효하지 않은 토큰입니다.' });
  }

  // 접근 게이트 — 아직 우리 회원인가, 유료화가 켜졌다면 구독이 있는가.
  // 판정은 src/lib/accessGate.ts 한 곳에 있다. 예전에는 이 검사가 파일
  // 여섯 곳에 복사돼 있었고, 회원 상태는 아예 보지 않아 탈퇴·거절된
  // 사람이 토큰이 만료되는 7일까지 계속 쓸 수 있었다.
  const denied = await checkAccess(supabase, decoded.userId, decoded.isAdmin === true);
  if (denied) return res.status(denied.status).json(denied.body);

  const apiKey = process.env.OPENAIAPIKEY || process.env.OPENAI_API_KEY;

  const { prompt, images, aspectRatio, feature, quality, inputFidelity, variantCount, referenceRoles } = req.body ?? {};

  // 관리자가 끈 기능은 서버에서도 막는다. 화면에서만 감추면 이미 열려 있던
  // 브라우저 탭이 계속 호출해 호출당 비용이 그대로 나간다.
  const imageTab = String(feature || '').startsWith('thumbnail') || aspectRatio === '1:1' ? 'thumbnail' : 'detail';
  const blocked = await tabDisabledMessage(supabase, imageTab, decoded.isAdmin === true);
  if (blocked) return res.status(403).json({ error: blocked });
  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: '프롬프트가 필요합니다.' });
  }

  // 모델/품질은 관리자 전역 설정(app_config)이 우선 — 모든 사용자에 동일 적용(비용 통제)
  const { imageModel, imageQuality } = await getImageConfig();
  const requestedQuality = ['low', 'medium', 'high'].includes(quality) ? quality : imageQuality;
  const n = Math.min(10, Math.max(1, Number(variantCount) || 1));
  const size = mapSize(String(aspectRatio || '9:16'));
  const referenceImages: string[] = Array.isArray(images) ? images.filter(Boolean) : [];
  const referenceRoleGuide = Array.isArray(referenceRoles) && referenceRoles.length > 0
    ? [
        'INPUT IMAGE ROLES:',
        ...referenceRoles.slice(0, 16).map((role: any, idx: number) => `- ${String(role || `Image ${idx + 1}`)}`),
      ].join('\n')
    : '';
  const isBundleReferenceRequest = Array.isArray(referenceRoles)
    && referenceRoles.some((role: any) => /bundle item|bundle-|조합|set/i.test(String(role || '')));
  const isPureWhiteCatalogMode = /PURE SOLID WHITE|WHITE CATALOG MODE|#FFFFFF|pure white vacuum/i.test(prompt)
    && /product-only|NO props|NO accessories|NO EXTRA OBJECTS|제품컷/i.test(prompt);
  const referenceLock = referenceImages.length > 0
    ? [
        'REFERENCE PRODUCT LOCK:',
        '- The uploaded reference image(s) are the strict source of truth for the product.',
        '- Preserve the exact product identity: product type, silhouette, cut, color, material texture, seams, trims, hardware, logo, print, graphic, pattern, lettering, embroidery, placement, scale, and visible details.',
        '- Do not redesign the product, do not recolor it, do not change black to white or white to black, do not shift the uploaded colors to a different color family, do not remove prints/graphics/logos/patterns, do not turn a printed product into a blank/plain product, and do not add graphics to a plain product.',
        '- You may change the fictional model, background, pose, lighting, and camera angle for advertising quality, but the product itself must remain the same as the reference.',
        isBundleReferenceRequest && referenceImages.length >= 2
          ? '- BUNDLE STRICTNESS: Uploaded bundle reference images are separate set items. When the prompt asks for a bundle, the selected bundle count must be visible in the image. Preserve visible differences between reference items, including color differences, prints, logos, patterns, and silhouettes. Do not output only one item and do not duplicate only one reference unless more units are needed to match the selected bundle count. For apparel Hook/hero bundle scenes with 2-4 products, use the same number of parallel models as products, each model wearing one different reference product. Do not show one worn product while other products are only held, folded, draped, hidden, or cropped. Make the products look like a coordinated set: same scale, same camera angle, same lighting, same background, matching styling, similar model pose or product presentation, and equal visual weight.'
          : '',
      ].join('\n')
    : '';
  const designerDetailPageDirection = isPureWhiteCatalogMode
    ? [
        'PURE WHITE CATALOG THUMBNAIL MODE:',
        '- Follow the user prompt over any general ecommerce styling direction.',
        '- Keep a pure solid white #FFFFFF empty background.',
        '- Product only. No props, no accessories, no decoration, no pedestal, no platform, no surface, no table, no shadows, no extra objects.',
        '- Do not add lifestyle styling or detail-page set design in this mode.',
      ].join('\n')
    : [
        'DETAIL PAGE DESIGN DIRECTION:',
        '- The result should look like a professional Korean ecommerce detail-page designer created a full visual section, not a basic product listing photo.',
        '- Avoid plain white background, isolated catalog cutout, blank studio sweep, centered marketplace product photo, and empty background.',
        '- Use layered composition, dimensional background color/texture, premium lighting, realistic shadows, product scale hierarchy, tasteful category-relevant props, pedestal/platform/surface when useful, and designed negative space.',
        '- If the prompt says no model/no person/product only, keep it product-only but still use a rich designer-made set and premium commercial art direction.',
      ].join('\n');
  const wantsNoAddedText = /SAFE CANVAS TEXT MODE|NO TEXT|The app will overlay Korean typography later|app will overlay all Korean copy later/i.test(prompt);
  const textRenderingPolicy = wantsNoAddedText
    ? [
        'STRICT NO-ADDED-TEXT POLICY:',
        '- This is safe canvas text mode. The application will overlay all marketing copy after image generation.',
        '- Do NOT generate any new readable text anywhere in the image: no Korean, no English, no letters, no numbers, no headlines, no slogans, no price, no discount badge, no label, no sticker, no watermark, no signage, no UI, no poster, no newspaper/book/magazine text, no package label text invented by the model.',
        '- Avoid props/backgrounds that contain readable text.',
        '- Exception: preserve only exact original logo/print/lettering already present on the uploaded reference product itself. Do not add, rewrite, translate, simplify, or hallucinate product lettering.',
        '- The copy-safe area must remain visually clean and blank for later canvas typography.',
      ].join('\n')
    : [
        'TEXT POLICY:',
        '- Only render text explicitly requested in the prompt. Do not add extra captions, labels, badges, watermarks, prices, or slogans.',
      ].join('\n');
  const finalPrompt = `${prompt}\n\n${referenceRoleGuide}\n\n${referenceLock}\n\n${designerDetailPageDirection}\n\n${textRenderingPolicy}\n\nQuality direction: ${COMMERCIAL_QUALITY_KEYWORDS}.`;

  try {
    if (isGeminiModel(imageModel)) {
      const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.API_KEY;
      if (!geminiKey) return res.status(500).json({ error: 'GEMINI_API_KEY가 설정되지 않았습니다.' });
      const parts: any[] = [];
      referenceImages.slice(0, 16).forEach((img) => {
        const { mime, buffer } = parseDataUrl(img);
        parts.push({
          inlineData: {
            mimeType: mime,
            data: buffer.toString('base64'),
          },
        });
      });
      parts.push({ text: finalPrompt });
      const ai = new GoogleGenAI({ apiKey: geminiKey });
      const response: any = await ai.models.generateContent({
        model: imageModel,
        contents: { parts },
        config: {
          imageConfig: {
            aspectRatio: mapGeminiAspectRatio(String(aspectRatio || '9:16')),
            imageSize: requestedQuality === 'high' ? '2K' : '1K',
          },
        },
      });
      const resultImages = extractGeminiImages(response);
      if (resultImages.length === 0) return res.status(502).json({ error: 'Gemini 이미지 데이터가 응답에 없습니다.' });
      const inputTokens = Math.max(0, Number(response?.usageMetadata?.promptTokenCount) || 0);
      const outputTokens = Math.max(0, Number(response?.usageMetadata?.candidatesTokenCount) || 0);
      try {
        await supabase.from('api_calls').insert({
          user_id: decoded.userId,
          feature: String(feature || (aspectRatio === '1:1' ? 'thumbnail-image' : 'detail-image')),
          model: imageModel,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cost_usd: 0,
        });
      } catch (logErr) {
        console.error('Gemini image usage log failed:', logErr);
      }
      return res.status(200).json({
        image: resultImages[0],
        images: resultImages,
        model: imageModel,
        provider: 'gemini',
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      });
    }

    if (!apiKey) return res.status(500).json({ error: 'OPENAIAPIKEY가 설정되지 않았습니다.' });

    let openaiRes: Response;
    // 결과를 JPEG로 받는다 — PNG(2~3MB)보다 훨씬 작아 만들어 보내는 시간과 내려받는 시간이 준다.
    // 이 옵션을 모르는 모델이면 400이 오므로, 그때는 옵션을 빼고 한 번 더 보낸다 (아래 callOpenAI).
    const callOpenAI = async (jpeg: boolean): Promise<Response> => {
    if (referenceImages.length > 0) {
      // 레퍼런스 제품 이미지가 있으면 편집(edit) 엔드포인트 사용
      const form = new FormData();
      form.append('model', imageModel);
      form.append('prompt', finalPrompt);
      form.append('quality', requestedQuality);
      form.append('size', size);
      form.append('n', String(n));
      if (jpeg) { form.append('output_format', 'jpeg'); form.append('output_compression', '92'); }
      if (
        inputFidelity &&
        ['high', 'low'].includes(inputFidelity) &&
        (imageModel === 'gpt-image-1.5' || imageModel === 'gpt-image-1')
      ) {
        form.append('input_fidelity', inputFidelity);
      }
      referenceImages.forEach((img, idx) => {
        const { mime, buffer } = parseDataUrl(img);
        const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
        form.append('image[]', new Blob([buffer], { type: mime }), `reference-${idx}.${ext}`);
      });

      return fetch('https://api.openai.com/v1/images/edits', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      });
    } else {
      // 레퍼런스가 없으면 생성(generation) 엔드포인트 사용
      return fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: imageModel,
          prompt: finalPrompt,
          quality: requestedQuality,
          size,
          n,
          ...(jpeg ? { output_format: 'jpeg', output_compression: 92 } : {}),
        }),
      });
    }
    };
    let asJpeg = true;
    openaiRes = await callOpenAI(true);
    let data: any = await openaiRes.json();
    if (openaiRes.status === 400 && /output_format|output_compression/i.test(JSON.stringify(data?.error ?? ''))) {
      asJpeg = false;
      openaiRes = await callOpenAI(false);
      data = await openaiRes.json();
    }
    const outMime = asJpeg ? 'image/jpeg' : 'image/png';
    if (!openaiRes.ok) {
      const e = data?.error || {};
      const detail = [e.message, e.code ? `(code: ${e.code})` : '', e.type ? `[${e.type}]` : '']
        .filter(Boolean)
        .join(' ');
      console.error('OpenAI image error:', JSON.stringify(data));
      // 분당 한도 초과(429): 클라이언트가 대기 후 자동 재시도하도록 retryAfter 전달
      if (openaiRes.status === 429) {
        const headerRetry = Number(openaiRes.headers.get('retry-after'));
        const m = /try again in ([\d.]+)\s*s/i.exec(e.message || '');
        const retryAfter = Number.isFinite(headerRetry) && headerRetry > 0
          ? headerRetry
          : (m ? Math.ceil(parseFloat(m[1])) : 12);
        return res.status(429).json({
          error: detail || '분당 이미지 생성 한도에 도달했습니다.',
          retryAfter,
        });
      }
      return res.status(502).json({
        error: detail || `OpenAI 이미지 생성 실패 (HTTP ${openaiRes.status})`,
      });
    }

    const b64 = data?.data?.[0]?.b64_json;
    if (!b64) return res.status(502).json({ error: '이미지 데이터가 응답에 없습니다.' });
    const resultImages = (data?.data || [])
      .map((item: any) => item?.b64_json ? `data:${outMime};base64,${item.b64_json}` : '')
      .filter(Boolean);

    const inputTokens = Math.max(0, Number(data?.usage?.input_tokens) || 0);
    const outputTokens = Math.max(0, Number(data?.usage?.output_tokens) || 0);
    const cost = calcCostUsd(imageModel, inputTokens, outputTokens);

    // 사용량 로깅 (실패해도 응답은 정상 반환)
    try {
      await supabase.from('api_calls').insert({
        user_id: decoded.userId,
        feature: String(feature || (aspectRatio === '1:1' ? 'thumbnail-image' : 'detail-image')),
        model: imageModel,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cost_usd: cost,
      });
    } catch (logErr) {
      console.error('Usage log failed:', logErr);
    }

    return res.status(200).json({
      image: `data:${outMime};base64,${b64}`,
      images: resultImages,
      model: imageModel,
      provider: 'openai',
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    });
  } catch (error: any) {
    console.error('Image generation failed:', error);
    return res.status(500).json({ error: error?.message || '서버 오류' });
  }
}
