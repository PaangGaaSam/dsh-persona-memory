# dsh-persona-memory

**English** · [简体中文](README.zh-CN.md)

> A **metacognition service** for a remote LLM, implemented as a DeepSeek Harness plugin.
> Not a "user memory plugin": the point is not to remember more, it is to give the model
> a self, a set of values, a way of deciding how to think this turn, and mechanisms that
> change it slowly.

The working hypothesis is that one path to AGI is *a remote model plus a metacognition
service*: the model supplies reasoning, this service supplies continuity, self-account,
values, affect, habit and the ability to look at its own thinking. Everything is local
files; nothing is uploaded.

**Version: v1.0.0**

## Three layers, kept in sync

| Layer | Where | Answers |
|---|---|---|
| **Concept model** | [`docs/concept-model.md`](docs/concept-model.md) | what the objects are, how they relate, what changes them |
| **Logic model** | [`bootstrap/defaults.v1.json`](bootstrap/defaults.v1.json) | initial values, thresholds, decay rates, weights |
| **Code** | `lib/` | what actually runs each turn |

A test (`test/alignment.test.mjs`) fails when a configured section has no reader, or when
a documented number drifts from the factory default. That guard exists because "the config
is there but nobody reads it" is the most common silent failure in this project.

## Two views of the model

**Architecture (structure)** — what the objects are, how they are grouped, and how a posture
selects among them. Colours are categories, not order; dashed lines are the factory default
chain, replaceable by the posture.

![Metacognition v8: object categories and posture](docs/images/architecture.svg)

**Data flow (dynamics)** — what flows where over time, and where attenuation, crisis and
memory live.

![Metacognition v6: current state, loops, outputs, memory](docs/images/dataflow.svg)

## What happens each turn

```
user message
  → posture: intuition / deliberate / explore / defense
      (picked from the last message, current fatigue, and this instance's character)
  → layer order + budget caps follow the posture
  → inject: lessons → current project → profile → persona
  → red line block, always first and outside the budget
  → one line appended to cognition/postures.jsonl
```

- `promptBudgetChars` (default **1200**) caps the memory block only. It excludes the red
  line, excludes the marker/separators, and has nothing to do with the model's context window.
- **Space pressure is orthogonal to urgency.** A full context is normal, not a rush.
  Compression is measured (`used / budget / shrunk / tight`) and reported in the panel and
  logs; it never changes the posture, and it never reorders anything silently.
- The posture is chosen from the **previous** message: prompt assembly runs before
  `agent/pre-step`, so the current message is not visible yet (documented, one-turn lag).

## What grows daily

At 17:00 (configurable) it reads every workspace's session log, writes one daily note, then
grows:

| Store | Content |
|---|---|
| `profile.md` | what it knows about you — preferences, habits, thinking patterns, red lines |
| `persona.md` | its own first-person self-account — the personality grows from here |
| `lessons.md` | hard rules, timely experience, retired rows (append-only, invalidate-only) |
| `facts.md` | verifiable details, **never injected**; looked up through `facts_search` |
| `cognition/objects.json` · `relations.json` · `self.json` | objects, per-object beliefs, self-model |
| `cognition/{facts,reflections,methods}.jsonl` | experience in three stages, with method status derived |

## The objects

| Object | What it is |
|---|---|
| 自我认知 self-knowledge | who I am, what I can and cannot do |
| 三观 values | worldview / values / life-view; empty at factory, elected per context once mature |
| 性格 character | three seeds (caution, exploration, speed); everything else derived |
| 兴趣 interest | domains with attention shares; can be promoted to habits |
| 目标 goal · 意义 meaning | what to do next vs. what is worth doing (slow, different weights) |
| 记忆 memory | experience (facts / reflections / methods), facts, relations |
| 情境 context | where I am, with whom, how much time is left |
| 姿态 posture | how this turn uses the objects — a mode, not a planned product |
| 习惯 habits | crystallized defaults; they wobble, archive, and can be revived |

Change mechanisms: **observation** (repetition promotes candidates), **reflection**,
**shock** (`trust × conflict × irreversibility × repetition`, threshold belongs to
character), **reward/punishment** (valence judged by the metacognition layer, tolerance
recovers daily).

## Honest status

### Works today

- daily digest → profile / self-account / lessons; red line survives `/new` and is injected first
- posture-shaped injection with a documented budget; compression visible in the panel and logs
- cognitive object layer written by the digest, readable through `/cognition`
- `/migrate` adds object tags to profile rows and splits lessons into reflection / methodology
  (sidecar files; source text never edited)
- idle maintenance: habit decay and tolerance recovery on a 60 s heartbeat
- destructive commands respect the cross-process `.run.lock`

### Mechanism only (stored, shown, but nothing writes them yet)

`character.json`, `values.json`, `current-state.json`, `appetites.json`, `habits.json`,
`interests.json`. The panel reads them; production has no producer for them yet, so
`/cognition` shows factory values. The posture's "read list" is logged, not yet used to
choose objects.

### Known limits

- posture is one turn late (assembly runs before `agent/pre-step`)
- posture records are per-step, not per-turn: production cannot see `session` / `turn`
- a fresh install has no `redline.json` until a protected rule exists; the panel says so
  instead of pretending the red line is active
- `/new` clears everything under `cognition/` except `self.json` and `redline.json`
- character bias is wired, but under the current weights it rarely flips the chosen posture

## Install

DeepSeek Harness → **Plugins → Add plugin** → point it at this directory. `@deepseek-ai/dsh-tools`
is a peer dependency supplied by the host.

Data lives in `$DSH_HOME/persona-memory/` (default `~/.dsh/persona-memory`). The settings page
shows run status, schedule, model, budget and a "run now" button.

## Commands

| Command | What it does |
|---|---|
| `/new` | preview what a reset would delete; `/new confirm` snapshots first, then clears |
| `/backup` | snapshot all memory into `backups/backup-<timestamp>/` |
| `/reload` | restore from the newest `backup-*` / `reset-*` snapshot, or a named one |
| `/migrate` | preview object tags / lesson kinds; `/migrate apply` writes the two sidecar files |

## Tools

`persona_digest` · `persona_profile` · `persona_status` · `persona_pin` · `persona_rollback` ·
`persona_note` · `facts_search` · `facts_add` · `facts_supersede` · `method_apply` · `event_record`

## Panel

Settings → Plugins → **Memory & persona**: profile / self-account / lessons / facts /
changes / weekly / history / daily note, plus **Cognitive objects** (character, values
maturity, current state, habits, interests, recent postures, injection budget, red line).

## Docs and tests

- [Concept model](docs/concept-model.md) · [Design log](docs/design.md) · [Status](docs/STATUS.md) · [Changelog](CHANGELOG.md)
- `node test/run.mjs` → 202 checks plus 16 imported suites; verified in five time zones
  (Shanghai, UTC, Los Angeles, Sydney, Berlin).

## License

MIT — see [LICENSE](LICENSE).
