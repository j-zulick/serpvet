// Open-only clients: the client ids in RESEARCH_OPEN_ONLY_CLIENTS (the public site's visitor client) may search the
// open engines and YaCy, and nothing else. They never cause a Google call (no Google engine, no browser fallback to
// Google, no SERP capture, no AI Mode), never spend money (no answer engines, no grounded answers, no model calls, no
// paid engines) and never start heavier work (research jobs, crawls, page reads). The gateway enforces this itself, on
// every route, whatever tools the client was granted, so a public visitor can't reach Google or OpenRouter even if
// a grant or an app setting is wrong.
export const OPEN_ONLY_TOOLS = Object.freeze(new Set(['search', 'research_search', 'status', 'research_status']));
// Engines an open-only client may not name: Google and DuckDuckGo go through the browser service (and Google's daily
// and hourly caps); Kagi is paid.
export const CLOSED_ENGINES = Object.freeze(new Set(['google', 'google_direct', 'duckduckgo', 'duckduckgo_direct', 'kagi', 'brave_api']));

export function openOnlyClients(env = {}) {
  const ids = String(env.RESEARCH_OPEN_ONLY_CLIENTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (ids.some(id => !/^[A-Za-z0-9_.-]{1,64}$/.test(id))) throw Error('invalid_open_only_clients');
  return new Set(ids);
}

const refuse = reason => ({ status: 'open_engines_only', error: true, reason });

// Pure: null when an open-only client may make this call, else the refusal. `kindOf(name)` gives a registry engine's
// kind ('free', 'open', 'paid') or null when the gateway doesn't know it.
export function openOnlyRefusal(name, args = {}, kindOf = () => null) {
  if (!OPEN_ONLY_TOOLS.has(name)) return refuse('tool_not_available_to_open_only_clients');
  const named = Array.isArray(args.engines) ? args.engines : null;
  if (named && named.some(e => CLOSED_ENGINES.has(e) || kindOf(e) === 'paid')) return refuse('engine_not_open');
  if (name !== 'search') return null;
  if (args.engines !== undefined && !named) return refuse('engines_must_be_named');   // 'free' and 'all' include Google
  if (args.session !== undefined && args.session !== 'signed_out') return refuse('signed_in_needs_google');
  if (args.archive || args.penalize_trackers) return refuse('option_not_available_to_open_only_clients');
  const unified = args.device !== undefined || args.location !== undefined || args.session !== undefined || args.lens !== undefined || args.rules !== undefined || args.listicles !== undefined;
  if (!named && unified) return refuse('engines_must_be_named');   // unified search defaults to 'free', which includes Google
  if (!named && args.sources !== 'open') return refuse('sources_must_be_open');
  return null;
}
