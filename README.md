# Night Watch: real-time bank rule engine

`GET /health`, `POST /decide`. Node.js 20+, no dependencies.

```
node server.js     # needs GEMINI_API_KEY (or ANTHROPIC_API_KEY / OPENAI_API_KEY)
node test.js       # engine checks, no key needed
```

## Design

| File | Job |
|---|---|
| `server.js` | HTTP, duplicate handling, per-night `seq` ordering, gap timeout |
| `engine.js` | validation, 49 features, rule evaluation, ledger, holds, freezes |
| `compiler.js` | English rule text to JSON condition, using an LLM |

- The LLM only **translates** rules. Every decision is made by deterministic code.
- Compiled rules are cached by text; a whole ruleset is one request.
- If a model fails, is slow or hits its rate limit, the next one is tried.
- State is in memory, so run exactly **one instance**.
- Node's single thread plus a per-night queue keeps balances correct under bursts.
- `GET /selftest` checks that the configured key can compile a rule.

## Assumption

The statement does not say how several matched rules combine. We take the strictest
decision (DECLINE > HOLD > APPROVE) and the reasons of the rules with that decision.

## AI assistants used

- **Claude Code** (Anthropic): coding assistant for building, testing and deploying this service.
- **Google Gemini API**: used at runtime only, to translate the English rule texts into JSON conditions (`compiler.js`). It makes no decisions.
