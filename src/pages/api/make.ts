import type { APIRoute } from 'astro';
import { sql, getSetting } from '../../lib/db';
import { verifySession } from '../../lib/auth';
import { generateText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TextAttachment {
  type: 'text';
  name: string;
  content: string;
}

interface ImageAttachment {
  type: 'image';
  name: string;
  mime_type: string;
  data: string; // base64
}

type Attachment = TextAttachment | ImageAttachment;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build the system + user prompt incorporating any text attachments.
 * Image attachments are returned separately for multimodal content parts.
 */
function buildPromptParts(rawPrompt: string, attachments: Attachment[]) {
  const textAttachments = attachments.filter((a): a is TextAttachment => a.type === 'text');
  const imageAttachments = attachments.filter((a): a is ImageAttachment => a.type === 'image');

  let prompt = rawPrompt;
  // Text attachments are already inlined by the CLI, but we also accept them
  // server-side for safety (e.g. future web clients).
  for (const att of textAttachments) {
    const ext = att.name.split('.').pop() ?? '';
    if (!prompt.includes(`[Attached File: ${att.name}]`)) {
      prompt += `\n\n[Attached File: ${att.name}]\n\`\`\`${ext}\n${att.content.trim()}\n\`\`\``;
    }
  }

  return { prompt, imageAttachments };
}

/**
 * The system instruction prepended to every request.
 */
const SYSTEM_INSTRUCTION = `Solve the user's request and verify the answer before responding.

If the request asks you to create, modify, or provide source code:
- Return only the final source code.
- Format the code cleanly and consistently.
- Use proper indentation, spacing, and line breaks.
- Follow standard conventions for the language.
- Do not include comments.
- Do not include explanations.
- Do not use Markdown code fences.
- Do not include any text before or after the code.
- The output must be directly writable to a source file.

If the request does not require source code:
- Return a concise, direct answer.
- Do not generate code unless it is necessary to answer the request.`;

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

export const POST: APIRoute = async ({ request, cookies }) => {
  // 1. Check API switch
  const apiEnabled = await getSetting('api_enabled');
  if (apiEnabled !== 'true') {
    return new Response(JSON.stringify({ error: 'API is currently disabled by admin' }), { 
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // 2. Authenticate user
  const cookie = cookies.get('session');
  if (!cookie) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { 
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const session = await verifySession(cookie.value);
  if (!session) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { 
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const today = new Date().toISOString().slice(0, 10);

  // Check expiration & rate limiting (100 requests/day for users, admin exempt)
  if (session.role !== 'admin') {
    const { rows } = await sql`SELECT expires_at, daily_calls, last_call_date FROM users WHERE id = ${session.userId}`;
    const user = rows[0];
    
    if (user?.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
      return new Response(JSON.stringify({ error: 'Account expired' }), { 
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const currentDaily = user?.last_call_date === today ? (user?.daily_calls || 0) : 0;
    if (currentDaily >= 100) {
      return new Response(JSON.stringify({ 
        error: 'Daily request limit reached (100 requests/day). Your quota resets at midnight UTC.' 
      }), { 
        status: 429,
        headers: { 
          'Content-Type': 'application/json',
          'Retry-After': '86400' 
        }
      });
    }
  }

  // Increment API usage and update session activity
  try {
    await sql`
      UPDATE users SET 
        api_calls = COALESCE(api_calls, 0) + 1,
        daily_calls = CASE WHEN last_call_date = ${today} THEN COALESCE(daily_calls, 0) + 1 ELSE 1 END,
        last_call_date = ${today}
      WHERE id = ${session.userId}
    `;

    if ((session as any).sid) {
      const ip = request.headers.get('x-forwarded-for') || 'Unknown IP';
      const city = decodeURIComponent(request.headers.get('x-vercel-ip-city') || '');
      const country = decodeURIComponent(request.headers.get('x-vercel-ip-country') || '');
      const location = (city && country) ? `${city}, ${country}` : (city || country || null);

      if (location) {
        await sql`UPDATE user_sessions SET last_active = CURRENT_TIMESTAMP, ip = ${ip}, location = ${location} WHERE id = ${(session as any).sid}`;
      } else {
        await sql`UPDATE user_sessions SET last_active = CURRENT_TIMESTAMP, ip = ${ip} WHERE id = ${(session as any).sid}`;
      }
    }
  } catch (err) {
    console.warn('Failed to update activity metrics:', err);
  }

  // 3. Extract prompt and attachments
  let body: { prompt?: unknown; thinking?: unknown; attachments?: unknown };
  try {
    body = await request.json();
  } catch (err) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), { 
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const { prompt: rawPrompt, thinking, attachments: rawAttachments } = body;

  if (!rawPrompt || typeof rawPrompt !== 'string') {
    return new Response(JSON.stringify({ error: 'Prompt is required and must be a string' }), { 
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (rawPrompt.length > 50000) {
    return new Response(JSON.stringify({ error: 'Prompt exceeds maximum length (50000 characters)' }), { 
      status: 413,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Parse and validate attachments
  const attachments: Attachment[] = [];
  if (Array.isArray(rawAttachments)) {
    for (const att of rawAttachments) {
      if (att?.type === 'text' && typeof att.name === 'string' && typeof att.content === 'string') {
        attachments.push({ type: 'text', name: att.name, content: att.content });
      } else if (
        att?.type === 'image' &&
        typeof att.name === 'string' &&
        typeof att.mime_type === 'string' &&
        typeof att.data === 'string'
      ) {
        // Basic MIME type allowlist
        const allowedMimes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
        if (allowedMimes.includes(att.mime_type)) {
          attachments.push({ type: 'image', name: att.name, mime_type: att.mime_type, data: att.data });
        }
      }
    }
  }

  // MOCK TEST BYPASS: Avoid token usage during automated testing
  if (rawPrompt === '__TEST_PROMPT__') {
    return new Response(JSON.stringify({ 
      success: true, 
      text: 'This is a mocked AI response for testing.', 
      provider: 'mock' 
    }), { 
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Build prompt with text attachments embedded
  const { prompt, imageAttachments } = buildPromptParts(rawPrompt, attachments);
  const hasImages = imageAttachments.length > 0;

  // 4. LLM Fallback Logic
  const allProviders = [
    {
      name: 'gemini',
      client: createOpenAI({ baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', apiKey: process.env.GEMINI_API_KEY || '' }),
      model: 'gemini-3.8-flash',
      hasKey: !!process.env.GEMINI_API_KEY,
      supportsImages: true,
    },
    {
      name: 'groq',
      client: createOpenAI({ baseURL: 'https://api.groq.com/openai/v1', apiKey: process.env.GROQ_API_KEY || '' }),
      model: 'openai/gpt-oss-20b',
      hasKey: !!process.env.GROQ_API_KEY,
      supportsImages: false,
    },
    {
      name: 'openrouter',
      client: createOpenAI({ baseURL: 'https://openrouter.ai/api/v1', apiKey: process.env.OPENROUTER_API_KEY || '' }),
      model: 'openai/gpt-oss-20b',
      hasKey: !!process.env.OPENROUTER_API_KEY,
      supportsImages: false,
    }
  ];

  let providers;
  if (thinking || hasImages) {
    // Gemini first for thinking mode and image support
    providers = [allProviders[0], allProviders[1], allProviders[2]];
  } else {
    providers = [allProviders[1], allProviders[2], allProviders[0]];
  }

  // If there are images, skip providers that don't support them
  const eligibleProviders = hasImages
    ? providers.filter(p => p.supportsImages)
    : providers;

  if (eligibleProviders.length === 0) {
    return new Response(JSON.stringify({
      error: 'Image attachments require a vision-capable model (Gemini). It is currently unavailable — try again later or remove the image files and use text only.',
      image_support_required: true,
    }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  let allErrors: Record<string, string> = {};
  for (const provider of eligibleProviders) {
    try {
      if (!provider.hasKey) {
        console.warn(`Skipping ${provider.name}, missing API key`);
        allErrors[provider.name] = 'Missing API key';
        continue;
      }

      let text: string;

      if (hasImages && provider.supportsImages) {
        // Multimodal request: build content parts array
        const userContent: Array<{ type: 'text'; text: string } | { type: 'image'; image: string; mimeType: string }> = [
          { type: 'text', text: `${SYSTEM_INSTRUCTION}\n\nUser request:\n${prompt}` }
        ];

        for (const img of imageAttachments) {
          userContent.push({
            type: 'image',
            image: img.data,
            mimeType: img.mime_type,
          });
        }

        const result = await generateText({
          model: provider.client(provider.model),
          messages: [{ role: 'user', content: userContent }],
        });
        text = result.text;
      } else {
        // Text-only request
        const result = await generateText({
          model: provider.client(provider.model),
          prompt: `${SYSTEM_INSTRUCTION}\n\nUser request:\n${prompt}`,
        });
        text = result.text;
      }

      const cleanText = text ? text.replace(/\0/g, '').replace(/^\uFEFF/, '') : text;
      return new Response(JSON.stringify({ success: true, text: cleanText, provider: provider.name }), { 
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });

    } catch (err: any) {
      console.error(`${provider.name} failed:`, err.message);
      allErrors[provider.name] = err.message;
    }
  }

  return new Response(JSON.stringify({ error: 'All models failed or no API keys were loaded', details: allErrors }), { 
    status: 500,
    headers: { 'Content-Type': 'application/json' }
  });
};
