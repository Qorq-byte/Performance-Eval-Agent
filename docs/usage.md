# Workflow and scoring guide

[Project home](../README.md) · [简体中文](./usage.zh-CN.md) · [Setup](./setup.md) · [API reference](./API.md)

Performance Eval Agent helps public finance, audit and legislative teams evaluate projects, departments, subnational government operations, special-purpose bonds and social security funds. You can also design custom indicators. Each project keeps step outputs, citations, revisions and a report so reviewers can trace a score, fill gaps or revisit a decision.

[Workflow](#runtime-flow) · [Features](#core-capabilities) · [Scoring](#scoring-and-evidence) · [Streaming](#streaming-and-step-navigation)

## Runtime flow

Open the evaluation workspace in the client, create a project and upload sample files. Check the parsing result for each file, then choose a model, a review perspective, an indicator type and a report template. You can enable knowledge-base retrieval and manual approval separately.

![Animated workflow showing uploads, evaluation steps, optional approvals, consistency checks and report export](./assets/workflow.svg)

| # | Step | Output |
|:--:|------|--------|
| 0 | Initialise | Read uploaded material and collect extraction results |
| 1 | Required documents | Checklist of what the evaluation needs |
| 2 | Core information | Extracted facts, categorised for later retrieval |
| 3 | Indicator system | Three-level indicators — ◆ optional approval |
| 4 | Score allocation | Point budget per indicator |
| 5 | Scoring criteria | What full / partial / zero credit means |
| 6 | Indicator table | The rendered evaluation table — ◆ optional approval |
| 7 | Scores & analysis | Per-indicator score + reason + citation anchor |
| 8 | Lessons learned | What worked, with supporting evidence |
| 9 | Problems & causes | Issues, root causes, evidence |
| 10 | Recommendations | Proposed actions for identified problems |
| 11 | Comprehensive conclusion | Overall rating — ◆ optional approval |
| 12 | Basic information | Project background section |
| 13 | Work profile | How the evaluation was carried out |
| 14 | Final report | Assembled document, consistency-checked |

◆ marks an additional approval node. The start request defaults to `require_approval=false`. With approval enabled, `interrupt()` waits for a decision after each marked step. Send `session_id`, `approval_step`, `approved` and optional `feedback` to `POST /api/agent/workflow/approve`. A rejection leaves the workflow at that approval point until a reviewer approves. Use the separate `pause` and `resume` endpoints for a user-requested pause.

## Core capabilities

| Task | What you can do |
| --- | --- |
| Read files | Upload text-based PDF, DOCX, XLSX, TXT, CSV, JPEG, PNG or BMP files up to 50 MiB each. Check `parse_success` before using a file. Convert old DOC and XLS files first. Run OCR on scanned PDFs before upload. Image recognition requires Tesseract with Chinese and English language data. |
| Inspect evidence | Retrieve passages from project files with source locations. Enable `use_rag` to include knowledge-base entries. Coverage records distinguish original, included and omitted characters. Summaries of long files have a separate budget. |
| Edit and review steps | Inspect completed text in `step_results`, preview AI edits, save manual changes, compare versions and roll back. Review affected steps in `review_steps` order. Adjust allocations in the indicator tree at step 3. Step 4 is read-only. |
| Compare outputs | Compare and select model candidates. Steps 9 and 10 can check for missing issues and recommendations, enabled by default in the API. Additional calls increase usage. |
| Assemble reports | Edit modules, chapter order and typography. Choose `simple` to omit the contents page, `standard` for the regular layout or `detail` to include a list of project files when available. The service checks for inconsistent totals, ratings and report text before Word and PDF export with `python-docx` and `reportlab`. |
| Collect responses | Publish a versioned questionnaire from the project indicators. Use scales, single or multiple choice and open text. Respondents may remain anonymous. Owners can view statistics and export CSV by version. |
| Ask the assistant | Select one of your projects, choose uploaded files or explicitly use no project context. Inspect citations, rename a conversation, stop generation or retry. Conversation history is scoped to the selected sources. |
| Administer the service | Manage users, models, prompt versions, knowledge entries, thresholds and notifications. Inspect usage, audit records, health and retention previews. |

## Automated checks and human review

**Structured output in steps 3, 4 and 7** goes through JSON parsing and checks on containers and usable entries. On a structural error, the system attempts at most one repair. It compares item counts and numeric scores to catch lost entries. If repair fails, reviewers can inspect the original text under `manual_review`. People still need to assess indicator design, the strength of the evidence and whether recommendations are practical.

### Scoring and evidence

The workflow retrieves project passages with BM25 and Chinese bigrams and selects evidence for each step. Knowledge-base entries can supply rules and context. A knowledge-base citation alone cannot establish a fact about the project. The input budget limits long documents. The system can summarise omitted sections in batches. `used_chars + omitted_chars = total_chars` tracks text allocation, and summaries can still miss details.

A model score must match a current indicator, fall within its allowed range and include a reason and verifiable support. Supported references include a retrieved project evidence ID (`evidence_id`), a material ID in the prompt (`material_id`), a retrieved file and line (`evidence_locator`), a mapped section number (`section_ordinal`) or an original heading (`heading`). A source line outside this step's retrieval (`material_locator`) is flagged for review.

| `disposition` status | Meaning | Counted |
| --- | --- | --- |
| `accepted` | A usable score is available for this indicator | Yes |
| `model_pending` | The model requested verification or more evidence | No |
| `anchor_weak` | A real source line outside this step's retrieved evidence | No |
| `anchor_too_coarse` | Only the file is identified | No |
| `anchor_unresolved` | The citation cannot be located | No |
| `score_invalid` | Missing, invalid or out-of-range score | No |
| `reason_missing` | Missing scoring rationale | No |
| `not_mentioned` | No score entry for this indicator | No |

Leaving a field blank and explicitly entering zero have different effects. `total_score` is the sum of the valid scores available so far. `complete` requires a valid allocation and a score for every leaf indicator. Otherwise `score_100` is `null` and the rating is pending verification. Review `no_evidence_scored` separately. It counts cases scored under a rule for missing documentation, a limitation that should be disclosed in the report.

### Projects, reports, questionnaires and chat

`GET /api/client/dashboard` distinguishes all your projects (`project_count`), completed workflows (`completed_workflows`) and projects with nonempty saved reports (`total_reports`). In `GET /api/client/reports`, `total` counts matches after filtering and `summary` covers all your projects. For workflow usage, `tokens_used=null` means the provider has yet to report usage. `estimated=true` on a streamed count marks an estimate.

- **Reports** use revisions. The manually saved database copy takes precedence. Supply the most recent `revision` when saving or reassembling. On HTTP 409, keep the draft and reconcile it with the latest version. If `draft=true`, review upstream changes first, then reassemble step 14 and export. Matching exports can be reused for up to ten minutes by default. Look for `reused=true`.
- **Questionnaires** are versioned. Opening a published form only reads that version. Generate a form or add questions explicitly. Send `questionnaire_version` and `submission_id`, reusing the same ID on retries. Signed-in submissions are associated with the account and version. Use `questionnaire_version=legacy` to inspect answers that predate versioning. Their row count cannot establish the number of respondents.
- **Chat** supports explicit context. Choose `project`, `files`, `none` or `auto` for `context_mode`. Pass `workflow_session_id` for a project and the relative `file_path` values returned by your uploads in `file_paths` for attachments. Old conversations without recorded sources start unlinked. Retry the same question with the original `request_id`. A completed turn saves the message pair and provider usage when available. Voice input depends on the browser. Search is local to the conversation, and you choose when to insert canvas notes into a prompt.

### Streaming and step navigation

Start a workflow with `POST /api/agent/workflow/start-stream`. A unique `session_id` lets you detect an accidental repeat start, which returns HTTP 409. You can inspect an earlier step while execution continues. Scrolling up pauses automatic following. The final text replaces the streamed draft.

- Workflow SSE events carry an `event` field inside the JSON `data` payload. Deduplicate by increasing `id`. Reconnect to `GET /api/agent/workflow/{session_id}/stream` with `Last-Event-ID` to replay missing events and continue receiving live deltas. The in-process buffer holds up to 400 recent frames per workflow. A snapshot may replace older frames. On `replace=true`, replace the current draft. Check `GET /api/agent/workflow/{session_id}/status` for the current state.
- Chat uses `POST /api/client/ai/chat/stream` and the SSE `event` line for `delta`, `done` and `error`. After a disconnect, inspect the conversation before sending a new question.
- Private project endpoints check authentication and ownership. Published questionnaire links allow anonymous responses. Use the `X-Request-ID` response header for support and the chat request body's `request_id` for retry deduplication.

## Verification

The [verification report](./optimization/final-report.md) covers both databases, browser interactions and test limitations. The 14-step replay used synthetic documents and a local model simulator. Check evidence and scores with your chosen model before using the results.
