import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const UPSTREAM = "https://github.com/openfrontio/OpenFrontIO.git";
const OUTPUT = "engine-build/upstream-inventory.json";

export function parseRemoteTags(output) {
  const refs = new Map();
  const peeled = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-f]{40})\s+refs\/tags\/(.+?)(\^\{\})?$/);
    if (!match) continue;
    const [, sha, tag, isPeeled] = match;
    (isPeeled ? peeled : refs).set(tag, sha.toLowerCase());
  }
  return [...refs].map(([tag, sha]) => ({
    tag,
    commit: peeled.get(tag) ?? sha,
    tagObject: peeled.has(tag) ? sha : undefined,
  })).filter(item => /^[0-9a-f]{40}$/.test(item.commit))
    .sort((a,b) => a.tag.localeCompare(b.tag, undefined, { numeric: true }));
}

export function mergeInventory(tags, releases, mainCommit, fetchedAt = new Date().toISOString()) {
  const releaseByTag = new Map(releases.map(release => [release.tag_name, release]));
  const entries = tags.map(({ tag, commit, tagObject }) => {
    const release = releaseByTag.get(tag);
    return {
      tag,
      commit,
      ...(tagObject ? { tagObject } : {}),
      ...(release ? { release: release.name ?? tag, publishedAt: release.published_at ?? null, prerelease: Boolean(release.prerelease) } : {}),
    };
  });
  const known = new Set(entries.map(entry => entry.commit));
  if (mainCommit && /^[0-9a-f]{40}$/.test(mainCommit) && !known.has(mainCommit)) {
    entries.push({ tag: "main", commit: mainCommit, channel: "main" });
  }
  entries.sort((a,b) => a.tag.localeCompare(b.tag, undefined, { numeric: true }));
  return {
    schema: 1,
    upstream: "openfrontio/OpenFrontIO",
    fetchedAt,
    tagCount: tags.length,
    releaseCount: releases.length,
    engines: entries,
  };
}

async function fetchReleases() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const response = await fetch(`https://api.github.com/repos/openfrontio/OpenFrontIO/releases?per_page=100&page=${page}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "OpenFront-Replay-Coach-engine-inventory" },
    });
    if (!response.ok) throw new Error(`GitHub releases API returned ${response.status}`);
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new Error("Unexpected releases API response");
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1].replaceAll("\\", "/")) {
  const remoteTags = execFileSync("git", ["ls-remote", UPSTREAM, "refs/tags/*", "refs/tags/*^{}"], { encoding: "utf8" });
  const mainRef = execFileSync("git", ["ls-remote", UPSTREAM, "refs/heads/main"], { encoding: "utf8" }).trim();
  const mainCommit = mainRef.split(/\s+/)[0]?.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(mainCommit ?? "")) throw new Error("Unable to resolve upstream main commit.");
  const tags = parseRemoteTags(remoteTags);
  const releases = await fetchReleases();
  const inventory = mergeInventory(tags, releases, mainCommit);
  const previous = (() => { try { return JSON.stringify(JSON.parse(readFileSync(OUTPUT, "utf8"))); } catch { return ""; } })();
  const next = JSON.stringify(inventory, null, 2) + "\n";
  if (previous === JSON.stringify(inventory)) {
    console.log(`Engine inventory is unchanged (${inventory.engines.length} refs; ${inventory.tagCount} tags, ${inventory.releaseCount} releases).`);
  } else {
    writeFileSync(OUTPUT, next);
    console.log(`Updated upstream inventory: ${inventory.engines.length} engine refs (${inventory.tagCount} tags, ${inventory.releaseCount} releases), main=${mainCommit}.`);
  }
}
