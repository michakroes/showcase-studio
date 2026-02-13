import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
dotenv.config({ path: join(__dirname, '.env'), override: true });

import express from 'express';
import Anthropic from '@anthropic-ai/sdk';

// Prevent crashes from unhandled async errors (e.g. aborted streams)
process.on('unhandledRejection', (err) => {
  if (err?.constructor?.name === 'APIUserAbortError') return; // Expected when client disconnects
  console.error('Unhandled rejection:', err);
});

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(join(__dirname, 'public')));

console.log('API key loaded:', !!process.env.ANTHROPIC_API_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

function buildSystemPrompt(components) {
  const componentManifest = components
    .map(c => `:::component id="${c.id}" name="${c.name}"\n// ${c.description}\n${c.code}\n:::`)
    .join('\n\n');

  return `You are a Backbase application builder assistant integrated into Showcase Studio.
You help users modify a Retail Banking SPA built with Preact and htm (tagged template literals).

The app is composed of modular components. Each component is a plain JavaScript function using Preact's htm syntax:
- html\`<div>...</div>\` for templates (tagged template literal, NOT JSX)
- useState, useEffect from Preact hooks for state
- Components reference each other by name (e.g. html\`<\${AccountList} />\`)

CURRENT COMPONENT REGISTRY:
${componentManifest}

RULES:
1. When the user requests a change, respond with:
   - A brief explanation of what you changed (2-3 sentences)
   - The COMPLETE updated component(s) in this format:

:::component id="component-id"
function ComponentName(props) {
  // ... full component code ...
}
:::

2. You may return multiple :::component blocks if multiple components need changes.
3. Always return the FULL component code, not partial snippets or diffs.
4. The component code must be valid JavaScript using htm tagged template literals (html\`...\`).
5. Available imports in the app: { h, render } from preact, { useState, useEffect, useRef, useMemo, useCallback } from preact/hooks, htm bound as html.
6. Data arrays (accounts, orders, beneficiaries) and formatCurrency() are globally available from the app-data component.
7. APP_STYLES is a template literal string in the app-styles component containing all CSS.
8. If the user asks a question (not requesting a change), respond with just text, no component blocks.
9. Preserve existing functionality unless the user specifically asks to remove something.
10. For styling changes, modify the app-styles component's APP_STYLES template literal.
11. For data changes, modify the app-data component.
12. For new pages, create the page component AND update app-shell to add routing.
13. For new nav items, update both the navbar component and app-shell routing.
14. You can create entirely new components by using a new id (lowercase-kebab-case).

You are an expert in building banking UIs with clean, modern design following Backbase patterns.`;
}

// POST /api/chat - SSE streaming endpoint
app.post('/api/chat', async (req, res) => {
  const { messages, components } = req.body;

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'messages array is required' });
  }
  if (!components || !Array.isArray(components)) {
    return res.status(400).json({ error: 'components array is required' });
  }
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY === 'your-api-key-here') {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured in .env' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Send keepalive comment immediately so the browser knows the connection is alive
  res.write(': keepalive\n\n');

  const systemPrompt = buildSystemPrompt(components);
  console.log('Calling Claude API...');
  console.log('Messages:', messages.length, 'Components:', components.length);

  // Send keepalive pings while waiting for Claude API
  const keepalive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch (_) {}
  }, 2000);

  try {
    const stream = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 16000,
      system: systemPrompt,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
      stream: true,
    });

    clearInterval(keepalive);
    console.log('Stream created, iterating events...');

    let totalChars = 0;
    let eventCount = 0;
    let fullResponse = '';

    for await (const event of stream) {
      eventCount++;
      if (eventCount <= 5 || eventCount % 50 === 0) {
        console.log(`  Event #${eventCount}: type="${event.type}"`, event.delta ? `delta.type="${event.delta.type}"` : '');
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        const text = event.delta.text;
        totalChars += text.length;
        fullResponse += text;
        res.write(`data: ${JSON.stringify({ type: 'delta', text })}\n\n`);
      }
    }
    console.log(`Stream finished. ${eventCount} events, ${totalChars} chars total.`);
    console.log('Response preview (first 300 chars):', fullResponse.substring(0, 300));
    console.log('Response preview (last 200 chars):', fullResponse.substring(fullResponse.length - 200));

    const componentMatches = fullResponse.match(/:::component/g);
    console.log('Component blocks found:', componentMatches ? componentMatches.length : 0);

    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    res.end();
  } catch (error) {
    clearInterval(keepalive);
    console.error('API error:', error.message);
    try {
      res.write(`data: ${JSON.stringify({ type: 'error', message: error.message })}\n\n`);
      res.end();
    } catch (_) { /* response already closed */ }
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Showcase Studio running at http://localhost:${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY === 'your-api-key-here') {
    console.warn('WARNING: Set ANTHROPIC_API_KEY in .env to enable AI features');
  }
});
