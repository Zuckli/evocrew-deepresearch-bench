# EvoCrew on DeepResearch Bench

<p>
  <a href="https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard"><img src="https://img.shields.io/badge/%F0%9F%A4%97%20Leaderboard-Verified%20%233%20(GPT--5.5)-F59E0B.svg" alt="HuggingFace Official Leaderboard Verified Rank #3" /></a>
  <a href="https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard"><img src="https://img.shields.io/badge/DeepResearch%20Bench-56.32%20%233%20%7C%20%231%20Open--Source-6366F1.svg" alt="DeepResearch Bench 56.32 Rank #3 (#1 Open-Source)" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-4F46E5.svg" alt="MIT License" /></a>
</p>

Reproducibility package for **EvoCrew** (`EvoCrew-deepseek-v4.1-flash-1017`, displayed as `EvoCrew (deepseek-v4.1-flash)`) on [DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench).

> **Main Project**: [**EvoCrew**](https://github.com/Zuckli/evocrew) — *Tasks end. Teams stay.*
>
> **Official Leaderboard Status**: **Verified & Live** on the [HuggingFace DeepResearch Bench GPT-5.5 Leaderboard](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) (commit [`1dbf7eb`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard/commit/1dbf7eb)) at **Rank #3 Overall 🥉 & #1 Open-Source (MIT)**.
>
> This repository is **strictly a focused experiment & reproducibility harness** for evaluating EvoCrew in the Deep Research scenario. EvoCrew itself is a general-purpose, long-lived, self-evolving multi-agent team harness designed for far broader domains beyond Deep Research (software engineering, data analysis, operations, enterprise workflows, and human-in-the-loop team collaboration).

---

## Official Verified Leaderboard Result (GPT-5.5 RACE · All-100)

| Entry | Rank | License | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability |
| --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **`EvoCrew (deepseek-v4.1-flash)`** | **#3 🥉 (#1 Open-Source)** | **MIT** | **56.32** | **56.61** | **57.99 (#2)** | **56.01** | **51.89** |

- **Official Leaderboard**: [`muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) (`data_gpt55/leaderboard.csv`, verified merge commit [`1dbf7eb`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard/commit/1dbf7eb))
- **Pre-Submission Local Self-Eval**: `56.37%` (`56.62` Comp / `58.05` Insight / `56.06` Inst / `52.00` Read; `100/100` beating expert references >50%), within `0.05` points of official maintainer re-verification.

---

## Overview

### Model & Runtime Configuration

- **Underlying LLM**: `deepseek-v4.1-flash` (used uniformly across Leader planning, Worker research/writing, post-task reflection, and Team Dream consolidation)
- **Architecture**: Persistent multi-agent team harness with a durable PostgreSQL control plane, Leader-driven DAG task decomposition, parallel Worker execution, living contracts, and post-task memory/skill consolidation (**Team Dream**).
- **Web & Evidence Tools**: Standard web search and page-reading tools exposed via the worker tool runtime.

### Experimental Protocol

- **Zero-to-One Self-Evolution**: The team starts from scratch with **zero pre-seeded domain specialists** (`--blank-reserve 0`), organically hiring, cultivating, promoting, and consolidating specialists across tasks through post-delivery reflection and Team Dream consolidation.
- **Zero Human Supervision**: All benchmark tasks are executed end-to-end autonomously without any human intervention, manual topic routing, or mid-run steering.
- **No Benchmark-Specific Prompt Engineering**: No prompts, rubrics, or heuristics tailored to DeepResearch Bench are injected into the team. The harness uses only its general-purpose multi-agent coordination contract and standard formal report formatting.

### What Is Included in This Repository

To keep verification lightweight and transparent for benchmark evaluators, this repository contains **only**:

1. **Minimal Benchmark Runtime (`apps/`, `packages/`, `scripts/bench/drb-zh.ts`)** — the exact harness services (`api`, `harness`, `worker`), PostgreSQL control plane, and DeepResearch Bench runner needed to reproduce runs end-to-end.
2. **Evolved Team Snapshot (`evolved-team/` + `scripts/import-evolved-team.ts`)** — the matured research team (72 active members, 85 accumulated skills, 292 experience notes, and team playbook/shared templates) that emerged organically through self-evolution. Evaluators can either inspect it directly, import it into PostgreSQL to run new queries immediately, or start from an empty team from scratch.

*(Raw benchmark outputs/articles are intentionally omitted from this code repository and submitted separately per the official DeepResearch Bench submission guidelines.)*

---

## Quick Start (Reproducing Runs)

### Prerequisites

- Node.js `>= 24`
- PostgreSQL `>= 16` (running locally or accessible via `DATABASE_URL`)
- An OpenAI-compatible API endpoint serving `deepseek-v4.1-flash` (configured via `~/.pi/agent/models.json` or provider env vars)
- Official [DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench) repository cloned locally (for `data/prompt_data/query.jsonl`)

### 1. Install Dependencies

```bash
npm install
npm run typecheck
```

### 2. Run From Scratch (Zero-to-One Self-Evolution)

```bash
npx tsx scripts/bench/drb-zh.ts \
  --arm fanout-warm \
  --lang all \
  --blank-reserve 0 \
  --max-core-roster 0 \
  --spawn-stack \
  --workers 6 \
  --model litellm/deepseek-v4.1-flash \
  --drb-dir /path/to/deep_research_bench \
  --out .data/bench/drb-run
```

The runner automatically provisions an isolated PostgreSQL schema and local stack (`api` + `harness` + `workers`), executes each query from `query.jsonl`, and writes outputs in the official DeepResearch Bench format (`{"id", "prompt", "article"}`) to `.data/bench/drb-run/raw/fanout-warm.jsonl`.

### 3. Optional: Run Using the Matured Evolved Team Snapshot

To evaluate directly on the evolved team stored in `evolved-team/`:

```bash
npx tsx scripts/import-evolved-team.ts \
  --db postgres://postgres@127.0.0.1:5432/harness_dev \
  --schema harness_drb_eval \
  --out .data/bench/drb-eval
```

Then invoke `scripts/bench/drb-zh.ts` pointing to the same `--schema` and `--out` directory.

---

## Limitations & Ongoing Optimization

This experiment represents an early milestone of applying EvoCrew to Deep Research and leaves substantial room for further improvement:

- **Cost-Efficient Backbone Only**: All roles in this run used a single lightweight model (`deepseek-v4.1-flash`); heterogeneous model routing (e.g., stronger reasoning models for planning/synthesis and lighter models for retrieval) has not yet been exploited.
- **Retrieval & Verification Depth**: Citation grounding, multi-hop academic PDF parsing, and automated cross-source numerical verification can be further strengthened.
- **Consolidation & Roster Dynamics**: Long-horizon skill pruning, cross-member knowledge distillation, and dynamic team sizing under compute budgets remain active areas of research in the main [EvoCrew](https://github.com/Zuckli/evocrew) repository.

---

## License

MIT License — see [LICENSE](./LICENSE).
