// Loads the ACT exam blueprint catalog: the exam-section axis (domains.yaml)
// and the study-oriented knowledge axis (knowledge.yaml).
//
// This is the single source of blueprint truth for the whole application —
// the question validator, the blueprint sampler, the scaled-score estimator,
// and both dashboard heatmaps all read from the shapes produced here. See
// domains.yaml for the three scored multiple-choice sections of the enhanced
// ACT and their published reporting categories.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml } from './yaml.js';

function readCatalogFile(dir, filename) {
  const path = join(dir, filename);
  if (!existsSync(path)) {
    throw new Error(`Catalog file not found: ${path}`);
  }
  return parseYaml(readFileSync(path, 'utf8'));
}

// Builds the domains Map and the jobTaskId -> domainId index in one pass.
function buildDomains(parsed) {
  const domains = new Map();
  const jobTaskIndex = new Map();

  const rawDomains = (parsed && parsed.domains) || [];
  for (const rawDomain of rawDomains) {
    const jobTasks = (rawDomain.jobTasks || []).map((t) => ({ id: t.id, name: t.name }));
    domains.set(rawDomain.id, {
      id: rawDomain.id,
      name: rawDomain.name,
      minPct: rawDomain.minPct,
      maxPct: rawDomain.maxPct,
      jobTasks,
    });
    for (const task of jobTasks) {
      jobTaskIndex.set(task.id, rawDomain.id);
    }
  }

  return { domains, jobTaskIndex };
}

// Both levels of the knowledge axis go into ONE map, because both levels are
// legal `knowledge:` tags on a question — a subtopic is not a display-only
// label the way a job task's parent domain is. Area entries carry their
// `subtopics` list and `parent: null`; subtopic entries carry their own id,
// name, an empty `subtopics`, and a `parent` pointing at the area id.
//
// Entries are keyed by bare id across BOTH levels, so an area id and a
// subtopic id may never collide. That is enforced here rather than left to
// the content validator, because a collision would not produce an invalid
// question — it would produce a question that silently validates against,
// and reports its accuracy into, the wrong heatmap row.
function buildKnowledge(parsed) {
  const knowledge = new Map();

  const rawAreas = (parsed && parsed.areas) || [];
  for (const rawArea of rawAreas) {
    const subtopics = (rawArea.subtopics || []).map((s) => ({ id: s.id, name: s.name }));

    if (knowledge.has(rawArea.id)) {
      throw new Error(`Knowledge catalog: duplicate id "${rawArea.id}".`);
    }
    knowledge.set(rawArea.id, {
      id: rawArea.id,
      name: rawArea.name,
      subtopics,
      parent: null,
    });

    for (const sub of subtopics) {
      if (knowledge.has(sub.id)) {
        throw new Error(
          `Knowledge catalog: duplicate id "${sub.id}" (subtopic of "${rawArea.id}"). ` +
          'Area and subtopic ids share one namespace and must all be distinct.'
        );
      }
      knowledge.set(sub.id, {
        id: sub.id,
        name: sub.name,
        subtopics: [],
        parent: rawArea.id,
      });
    }
  }

  return knowledge;
}

export function loadCatalog(dir = 'content/catalog') {
  const domainsParsed = readCatalogFile(dir, 'domains.yaml');
  const knowledgeParsed = readCatalogFile(dir, 'knowledge.yaml');

  const { domains, jobTaskIndex } = buildDomains(domainsParsed);
  const knowledge = buildKnowledge(knowledgeParsed);

  return { domains, knowledge, _jobTaskIndex: jobTaskIndex };
}

export function jobTaskDomain(catalog, jobTaskId) {
  return catalog._jobTaskIndex.get(jobTaskId) ?? null;
}

// Top-level knowledge areas only, in catalog order — what the dashboard's
// knowledge heatmap uses for its rows (each with its subtopics as children).
export function knowledgeAreas(catalog) {
  return [...catalog.knowledge.values()].filter((k) => k.parent === null);
}
