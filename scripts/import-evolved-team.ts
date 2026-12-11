#!/usr/bin/env node
/**
 * Import the evolved EvoCrew research team snapshot (`evolved-team/`) into a PostgreSQL schema
 * so evaluators can directly run new tasks on the matured team without re-evolving from scratch.
 *
 * Usage:
 *   npx tsx scripts/import-evolved-team.ts \
 *     --db postgres://postgres@127.0.0.1:5432/harness_dev \
 *     --schema harness_drb_eval \
 *     --out .data/bench/drb-eval
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Database } from '@harness/db';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv: string[]) {
  let dbUrl = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/harness_dev';
  let schema = process.env.DB_SCHEMA ?? 'harness_drb_eval';
  let outDir: string | null = null;
  let tenantId = process.env.TENANT_ID ?? 'default';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--db' && argv[i + 1]) dbUrl = argv[++i]!;
    else if (a === '--schema' && argv[i + 1]) schema = argv[++i]!;
    else if (a === '--out' && argv[i + 1]) outDir = argv[++i]!;
    else if (a === '--tenant' && argv[i + 1]) tenantId = argv[++i]!;
  }
  return { dbUrl, schema, outDir, tenantId };
}

async function main() {
  const { dbUrl, schema, outDir, tenantId } = parseArgs(process.argv.slice(2));
  const snapshotDir = resolve(repoRoot, 'evolved-team');

  const teamData = JSON.parse(await readFile(join(snapshotDir, 'team.json'), 'utf8'));
  const skills = JSON.parse(await readFile(join(snapshotDir, 'skills.json'), 'utf8')) as Array<Record<string, any>>;
  const notes = JSON.parse(await readFile(join(snapshotDir, 'notes.json'), 'utf8')) as Array<Record<string, any>>;
  const playbookMd = await readFile(join(snapshotDir, 'playbook.md'), 'utf8');

  // Ensure schema and migrations exist
  const db = new Database(dbUrl, schema, 2, resolve(repoRoot, 'packages/db/migrations'));
  await db.migrate();
  await db.close();

  const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schema.replace(/"/g, '')}"`);
    await client.query('BEGIN');

    const { id: teamId, leader_id: leaderId, name: teamName } = teamData.team;

    await client.query(
      `INSERT INTO teams (tenant_id, id, leader_id, name, lifecycle, revision, actor_id, correlation_id)
       VALUES ($1, $2, $3, $4, 'active', 1, 'import', 'team-import')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, teamId, leaderId, teamName],
    );

    for (const m of teamData.members as Array<Record<string, any>>) {
      await client.query(
        `INSERT INTO members (tenant_id, id, team_id, role, parent_member_id, lifecycle, revision, actor_id, correlation_id)
         VALUES ($1, $2, $3, $4, $5, 'active', 1, 'import', 'team-import')
         ON CONFLICT (id) DO NOTHING`,
        [tenantId, m.id, teamId, m.role, m.parent_member_id ?? null],
      );
      await client.query(
        `INSERT INTO member_profiles (
           tenant_id, member_id, display_name, bio, specialty_tags, bounded_memory,
           runner_config, is_blank_slate, roster_tier, rank_level, revision, actor_id, correlation_id
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, $10, 1, 'import', 'team-import')
         ON CONFLICT (member_id) DO NOTHING`,
        [
          tenantId,
          m.id,
          m.display_name ?? null,
          m.bio ?? null,
          JSON.stringify(m.specialty_tags ?? []),
          m.bounded_memory ?? '',
          JSON.stringify(m.runner_config ?? {}),
          Boolean(m.is_blank_slate),
          m.roster_tier ?? 'core',
          Number(m.rank_level ?? 0),
        ],
      );
    }

    for (const s of skills) {
      const sha = createHash('sha256').update(String(s.skill_md ?? ''), 'utf8').digest('hex');
      await client.query(
        `INSERT INTO member_skills (
           tenant_id, id, member_id, slug, name, description, category, tags,
           skill_md, supporting_files, status, pinned, locked, use_count,
           content_sha256, revision, actor_id, correlation_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, 'active', $11, $12, $13, $14, 1, 'import', 'team-import')
         ON CONFLICT (id) DO NOTHING`,
        [
          tenantId,
          s.id,
          s.member_id,
          s.slug,
          s.name,
          s.description ?? '',
          s.category ?? 'general',
          JSON.stringify(s.tags ?? []),
          s.skill_md ?? '',
          JSON.stringify(s.supporting_files ?? {}),
          Boolean(s.pinned),
          Boolean(s.locked),
          Number(s.use_count ?? 0),
          sha,
        ],
      );
    }

    for (const n of notes) {
      await client.query(
        `INSERT INTO member_notes (
           tenant_id, id, member_id, topic, content, tags, status,
           promoted_skill_slug, hit_count, revision, actor_id, correlation_id
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'active', $7, $8, 1, 'import', 'team-import')
         ON CONFLICT (id) DO NOTHING`,
        [
          tenantId,
          n.id,
          n.member_id,
          n.topic ?? '',
          n.content ?? '',
          JSON.stringify(n.tags ?? []),
          n.promoted_skill_slug ?? null,
          Number(n.hit_count ?? 0),
        ],
      );
    }

    const sharedAssets: Record<string, string> = {};
    for (const fname of ['citation-discipline.md', 'source-ledger-minimum.md']) {
      try {
        sharedAssets[`templates/${fname}`] = await readFile(join(snapshotDir, 'shared-assets', fname), 'utf8');
      } catch {
        // optional asset
      }
    }

    await client.query(
      `INSERT INTO team_playbooks (
         tenant_id, team_id, playbook_md, shared_assets, projects_since_last_dream,
         revision, actor_id, correlation_id
       )
       VALUES ($1, $2, $3, $4::jsonb, 0, 1, 'import', 'team-import')
       ON CONFLICT (team_id) DO NOTHING`,
      [tenantId, teamId, playbookMd, JSON.stringify(sharedAssets)],
    );

    await client.query('COMMIT');

    if (outDir) {
      const absOut = resolve(outDir);
      await mkdir(absOut, { recursive: true });
      await writeFile(
        join(absOut, 'warm-team-state.json'),
        JSON.stringify({ team_id: teamId, created_at: new Date().toISOString(), completed_task_ids: [] }, null, 2) + '\n',
        'utf8',
      );
    }

    console.log(
      `Imported evolved team ${teamId} into schema "${schema}": ` +
        `${teamData.members.length} active members, ${skills.length} skills, ${notes.length} notes.`,
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
