# ACT Quiz

A local, offline study tool for the ACT's three scored multiple-choice
sections: English, Mathematics, and Reading. It adapts to you: it keeps track
of what you've answered, favors questions you're weak on or overdue for
review, and uses spaced repetition (a Leitner system) so mastered material
shows up less and struggling material shows up more. Everything — the question
bank, your answer history, the server — runs on your own machine. Nothing is
sent anywhere.

## Disclaimer — read this first

The 400 questions in this bank were **written by an AI** (Claude, an Anthropic
model). They were written against ACT's publicly published test description —
its section lengths, its reporting categories, and the skills each category
names — in the style of ACT-format items, but:

- **This is not real ACT content.** No official ACT questions, passages, or
  answer keys were used, copied, or reproduced. Every reading passage in this
  bank is original prose written for it; where a passage mentions a study, an
  artist, a species, or a historical episode, that reference is invented for
  the purpose and is not a citation of anything real.
- **This project is not affiliated with, endorsed by, or connected to ACT,
  Inc.** ACT® is a registered trademark of ACT, Inc., used here only to
  identify the exam this tool prepares for.
- **This is not a substitute for your coursework, your teacher, or official
  practice tests.** Where this app's content and what you were taught in class
  disagree, trust your class.
- The content was written carefully, but it has not been reviewed by a
  professional test-prep editor. Treat it as practice material, not ground
  truth.

If you find a question that's wrong, confusing, or ambiguous, flag it in the
app (see **How to add or fix questions** below) — that's exactly what the flag
feature is for.

## What this targets: the enhanced ACT, English / Math / Reading only

ACT changed the test in April 2025. Section lengths shrank and Science became
**optional**, no longer part of the composite. This app targets the enhanced
format and covers **only the three sections that all test takers sit and that
all three feed the composite**:

| Section | Questions | Time | Share of this bank's blueprint |
|---|---|---|---|
| English | 50 | 35 min | 38% |
| Mathematics | 45 | 50 min | 34% |
| Reading | 36 | 40 min | 28% |

**Science and the optional Writing essay are deliberately out of scope.**
Science is optional on the real test and scored separately from the composite;
the essay cannot be auto-graded by an engine like this one. If you are sitting
either, you will need to prepare for it elsewhere — this app will not help you
and does not pretend to.

Within each section, questions are filed under the reporting categories ACT
publishes a subscore for:

- **English** — Production of Writing; Knowledge of Language; Conventions of
  Standard English
- **Mathematics** — Preparing for Higher Math; Integrating Essential Skills;
  Modeling
- **Reading** — Key Ideas and Details; Craft and Structure; Integration of
  Knowledge and Ideas

A second, cross-cutting **knowledge axis** (`content/catalog/knowledge.yaml`)
tracks what a question is *about* rather than how it is scored — punctuation,
quadratics, vocabulary in context, and so on, at two levels of granularity.
The dashboard shows both axes as separate heatmaps because they answer
different questions: "which subscore is dragging me down?" and "what do I
actually need to go review?"

## Requirements and running it

- **Node.js 24 or newer.** This app uses Node's built-in `node:sqlite` module,
  which was only added to Node in a recent release and needs a current version.
- No `npm install` is needed — this project has **zero npm dependencies**.
  Everything (the YAML parser, the HTTP server, the SQLite wrapper) is either
  hand-written or built into Node itself.

To run it:

```
npm start
```

This starts the server and prints the URL to open, typically:

```
ACT Quiz server listening:
  Local: http://localhost:3030
  LAN:   http://192.168.x.x:3030
```

Open `http://localhost:3030` in a browser on the same machine. To use it from
your phone or another device on the same Wi-Fi network, open the `LAN` address
instead. Both devices need to be on the same network; if the server machine
has a firewall, it may need to allow inbound connections on the port (3030 by
default; override with the `PORT` environment variable).

There is also a content-authoring helper that prints bank coverage against
everything the test suite asserts on:

```
node scripts/bank-report.js
```

It reports per-section counts against the blueprint, multiple-choice counts
against what a full mock needs, the difficulty spread, correct-answer position
balance, and every catalog tag no question carries yet.

## A note about `node:sqlite`

This app stores your progress in a real SQLite database file
(`data/progress.db`) using Node's built-in `node:sqlite` module. As of this
writing, `node:sqlite` is an **experimental** Node.js feature — you'll see an
`ExperimentalWarning` printed when the server starts. That warning is expected
and safe to ignore; it's left visible on purpose rather than suppressed,
because silently hiding a warning about an experimental dependency is the
wrong instinct for something holding your only copy of your study data.

If a future Node release ever changes or removes `node:sqlite` in a way that
breaks this app, the database itself is plain, standard SQLite — nothing
proprietary. Swapping the storage layer to a package like `better-sqlite3` is a
one-file change confined to `src/db.js`, and it requires **no schema
migration**.

## Backing up your progress

**`data/progress.db` is the only file in this project that cannot be
regenerated if you lose it.** The question bank (`content/`) and all the code
are just files you already have; your answer history — every attempt, every
flag, every session — lives only in that one database file.

To back it up: **stop the server first**, then copy `data/progress.db`.

This matters because the database runs in SQLite's WAL (write-ahead log) mode.
While the server is running, recent writes can sit in sidecar files next to the
main one — `data/progress.db-wal` and `data/progress.db-shm` — before SQLite
folds them back into `progress.db` itself. If you copy just `progress.db` while
the server is live, you can end up with a backup that's missing your most
recent attempts, sometimes even a whole in-progress session. Stop the server
(so those sidecar files get checkpointed and cleaned up), *then* copy
`data/progress.db`. Restoring is the reverse.

## How the adaptive engine works

Every question you answer is scored on two axes at once: whether you got it
**right**, and how **confident** you said you were (each question asks "sure"
or "unsure" after you answer). Crossing those gives four outcomes:

| | Correct | Incorrect |
|---|---|---|
| **Sure** | Mastered | **Misconception** |
| **Unsure** | Fragile | Known gap |

The one that matters most is **confidently wrong** — a "misconception."
Getting a question wrong while unsure just means you know you don't know it
yet, which is a normal, low-stakes gap. Getting it wrong while sure you had it
right means you've learned something incorrectly and will keep applying that
wrong answer with confidence until it's corrected. On a timed test that is
especially expensive, because a confident wrong answer is one you will not
spend any time re-checking. The scheduler weights this case the heaviest of
anything it tracks.

Underneath that, each question also moves through a **Leitner box** system (six
boxes, 0 through 5). Answer a question correctly while confident and it
advances a box and won't be due again for a while — the interval roughly
doubles each time you move up (same day, then ~1 day, 3 days, a week, ~2.5
weeks, 5 weeks). Answer it wrong and it drops straight back to box 0, due again
immediately.

The question picked next in an adaptive session blends: how overdue a question
is, how weak your recent accuracy is on its topic, whether you've never seen it
before, and whether it's flagged as a recent misconception — plus a small
amount of randomness so sessions don't feel robotic. You can tune the relative
weight of each of these under Settings.

## How the estimated 1–36 score works, and what it isn't

The dashboard's headline number is an **estimated composite**, with an
estimated score for each section beneath it. Read this before trusting it.

The real ACT does not convert percent-correct to a scaled score with a fixed
formula. Every administered form has its **own** raw-to-scale conversion table,
published with that form and built by equating it against previous forms so
that a 28 means the same thing across sittings. There is no general table, and
this app has no access to the ones that exist.

What `src/scoring.js` contains instead is an approximation: a piecewise-linear
curve fitted through the shape those published tables consistently have —
steep at the top (the last few raw points are worth several scale points),
gentler through the middle, floored at 1. It is close enough to tell you "you
are in the mid-20s and the gap to 30 is real," and nowhere near precise enough
to be treated as a score.

Two rules are enforced in code rather than left to good intentions:

- **No score is shown from thin evidence.** A section with fewer than 5 recent
  attempts shows a dash, not a number. A composite appears only once *every*
  section clears that bar — a composite averaged over whichever sections happen
  to have data would be a fabrication.
- **Score estimates use raw accuracy, never smoothed accuracy.** The rest of
  the app applies Laplace smoothing when ranking weak topics, which is correct
  there and wrong here: smoothing would hand a section with zero attempts a 50%
  accuracy and a scale score around 19, a number invented out of no evidence at
  all.

The **session summary** also reports an estimated score for that sitting alone,
computed from that session's own answers. The dashboard figure is computed over
a rolling window of your recent attempts across all sessions, so the two will
differ — that is expected, and each is labeled with what it covers.

## The mock exam

Mock mode draws a full **131-question sitting**: exactly 50 English, 45 Math,
and 36 Reading, delivered in that order as three contiguous blocks, the way the
real test is administered. Feedback is withheld until the whole exam is
finished. A single **125-minute** countdown runs (the sum of the three real
section times), with a per-section pace indicator that tells you whether you
are ahead of or behind ACT pace going into the section you are in.

Only `multiple_choice` items are drawn — the real ACT is entirely multiple
choice, and the other four item types in this bank are study drills (see
below).

## How to add or fix questions

Questions live as YAML files under `content/questions/`, organized into
subfolders by section. Each file has a top-level `questions:` list. Here's a
complete, minimal `multiple_choice` example:

```yaml
questions:
  - id: eng-501
    type: multiple_choice
    domain: english
    job_task: conventions-of-standard-english
    knowledge: [punctuation, commas]
    difficulty: 2
    stem: |
      The library, which opened in 1912[,] still houses the original card
      catalog in its east reading room.

      Which choice best corrects the bracketed portion?
    reference: "ACT test description — English, Conventions of Standard English"
    options:
      - text: ", (no change)"
        correct: true
        rationale: >
          A nonessential clause needs a comma on BOTH sides. The opening comma
          is already there, so the closing comma is required to match it.
      - text: "(delete the comma)"
        correct: false
        rationale: >
          This leaves the nonessential clause with an opening comma and no
          closing one -- the most common comma error on the test.
      - text: ";"
        correct: false
        rationale: >
          A semicolon separates independent clauses, and what follows has no
          subject of its own.
      - text: " --"
        correct: false
        rationale: >
          A dash could close the interrupter only if a dash had opened it;
          the marks around an interrupter must match.
```

Required fields on every question, regardless of type:

- `id` — unique across the whole bank.
- `type` — one of `multiple_choice`, `multiple_response`, `build_list`,
  `drag_drop`, `options_table`.
- `domain` — one of `english`, `math`, `reading`
  (`content/catalog/domains.yaml`).
- `job_task` — a reporting-category id, which must actually belong to the
  `domain` you declared.
- `knowledge` — a non-empty list of tags from
  `content/catalog/knowledge.yaml`. **Both levels are valid tags**: areas
  (`geometry`) and subtopics (`circles`). At least one tag must be a top-level
  area, so the dashboard heatmap never grows an empty parent row above a
  populated child.
- `difficulty` — `1` (easier), `2` (medium), or `3` (harder).
- `stem` — the question text, including its passage for Reading items.
- `reference` — a citation for where this content comes from.

Type-specific shape requirements:

- `multiple_choice`: **4 or 5** `options`, exactly 1 marked `correct: true`.
  Four for English and Reading, five for Math — the real test is inconsistent
  here, and so is this.
- `multiple_response`: 5–6 `options`, 2–3 marked `correct: true`.
- `build_list`: at least 3 `steps` (in correct order) plus a question-level
  `rationale` explaining the sequence.
- `drag_drop`: at least 2 `categories` and at least 4 `items`, each item
  assigned to a declared category, every category used by at least one item.
- `options_table`: at least 2 `columns` and at least 3 `rows`, each row's
  `answer` resolving to a declared column.

Every `option`/`step`/`item`/`row` needs non-empty `text` and (except
`build_list` steps) a non-empty `rationale` explaining *why* it's right or
wrong — not just restating the option.

**One parser caveat:** the YAML parser here is a hand-written subset
(`src/content/yaml.js`) and does **not** support a quoted scalar wrapped across
two lines. Keep every `text:` value on a single line; use `|` or `>` block
scalars for anything long (stems and rationales).

To check your work, run:

```
npm test
```

This runs the full test suite, including the content validator, against every
question in `content/questions/`. The validator reports **every** problem it
finds in one pass — not just the first one — and every error message is
prefixed with the source file and the question id
(`content/questions/english/conventions-punctuation.yaml:eng-001: ...`), so you
can fix a whole batch of mistakes from one run.

**Flag-and-fix workflow:** if you spot a bad question while actually taking a
quiz, use the "Flag" button on that question. Flagging doesn't change the
question — it just records a note in the database. Go to the Flag review screen
in the app to see everything you've flagged, along with the exact source file
each one lives in; open that YAML file, fix the question, run `npm test`, then
mark the flag resolved.

## Known limitations

- **The mock exam is exam-shaped, not a real ACT.** It draws the right number
  of questions per section in the right order under the right total time limit,
  but it is a fixed form drawn from a 400-question bank, it is not equated
  against anything, and your result on it does **not** predict your score on
  test day.
- **Per-section timing is displayed, not enforced.** The mock runs one
  125-minute clock with a pace indicator. Running past English's 35 minutes
  eats into your Math time exactly as it would on test day, but nothing stops
  you — there is no hard section cutoff and no forced advance. Enforcing that
  would mean the server tracking section boundaries and refusing late answers,
  a real change to the grading contract for a single-user study tool.
- **Reading passages are short and self-contained.** The real Reading section
  gives you a ~750-word passage with ten questions hanging off it, and part of
  the skill it tests is managing that: budgeting time across a long text,
  holding its structure in your head. This bank pairs each question with its
  own short passage instead, because a spaced-repetition scheduler serves one
  question at a time with no way to reuse a shared passage. **Practice
  full-length passages elsewhere** — this app drills the reasoning, not the
  stamina.
- **No Science section and no Writing essay.** See the scope note above. Both
  are genuinely absent, not partially covered.
- **Math questions describe figures in words.** Where the real test prints a
  diagram, this bank states the relevant facts in the stem. That removes a real
  skill the test measures — reading a figure — and you should practice it
  against material that has actual figures.
- **The estimated score is an approximation of a table this app cannot see.**
  See the scoring section above. It is directionally useful and should not be
  quoted as a score.
- **Default quiz length is a browser-local preference, not a server setting.**
  The "default quiz length" you pick in Settings is stored in your browser's
  `localStorage`, not in the server-side database like the scheduler weights
  and accuracy window are. It's a pure UI convenience with no effect on
  question selection or your progress data, but it won't follow you to another
  browser or device the way your actual progress does.
- **For ordering questions ("put these steps in order"), the correct sequence
  is present in the data sent to the browser.** The server sends each step's
  text in its authored order, and for this question type the authored order IS
  the answer key — there's nothing separate to redact. The on-screen shuffle is
  a study aid, not a security boundary: anyone opening their browser's network
  tab while answering one of these could read the correct order out of the
  response. Left as-is deliberately — this is a single-user localhost tool
  where the only person who could exploit it is you, on your own study
  material. Note that this affects only the drill formats; no `multiple_choice`
  item leaks anything.
