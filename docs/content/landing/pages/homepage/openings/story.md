# Opening: homepage, story-led

## 2. Hero

<!-- Layout: split -->

**Headline:** "Stop telling your agent which API your stack uses."
**Subhead:** "For Vite, Vue and Nuxt with Claude Code, Cursor or Codex. Paste one prompt and leave it working. Your agent runs Vite Doctor, looks up the details it needs to fix findings, and reruns before you merge."

**CTA Primary:** `Copy prompt` → copies a prompt into the coding agent that runs `npx vite-doctor .`, fixes what it reports and reruns; Terminal tab in the same box shows `pnpm dlx vite-doctor .`
**Next to the button:** "Free and MIT. The Terminal command doesn't edit source; the copied prompt asks your agent to make changes."
**CTA Secondary:** `Get started` → Get started page for manual install

> **Visual:** Real NUXT0026 agent report: `$fetch` before, `useAsyncData` after

<!-- TODO: needs screen capture of NUXT0026 agent report and anonymous before/after diff from Case 3 -->

> **Badge:** 19,000 npm downloads a week

---

## 4. Problem

<!-- Layout: cards -->

**Headline:** "You left the agent alone. Now you're back in the diff."

### Your agent ignores the APIs you installed

VueUse is in `package.json`, and your agent still writes `navigator.clipboard` by hand instead of `useClipboard`. On SSR pages it calls `$fetch` instead of `useAsyncData` or `useFetch`, and puts an `<a>` four lines above a `<NuxtLink>` in the same component.

> **Visual:** Code diff writing `navigator.clipboard` in a project with VueUse

### Even CLAUDE.md doesn't stick

You add another "use X, not Y" rule to `CLAUDE.md` or `AGENTS.md` after a bad diff. A few prompts later, the agent ignores it anyway, and you have to keep repeating the same conventions in chat.

> **Visual:** `CLAUDE.md` growing with "use X, not Y" rules

### Plausible diffs that slip past review

The agent writes code that looks good and plausible at a glance, even when it hallucinates options that do not exist or leaves `{ initOnMounted: true }` off `useLocalStorage`. You merge it, and users hit a hydration mismatch, a page that fetches twice, or a logo link that reloads the whole app.

> **Visual:** Anonymous diff missing `initOnMounted` on a `useLocalStorage` panel

### Fix it by hand, or roll back and try again

Once a few framework bugs get past review, everything has to be checked manually and often fixed or rolled back to try again. You stop leaving the agent working on its own, and the time it saved is gone.

> **Visual:** Revert and manual fix commits after an agent PR

---
