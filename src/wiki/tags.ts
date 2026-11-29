/**
 * edit_tags — changes the tags of one article or a group: add, remove,
 * replace (a swap on some articles, or a rename across the wiki), or set
 * the whole list.
 *
 * The API only takes a resource's tags as a whole list, with no version to
 * guard it, and a bulk change has no undo. Hence:
 *
 * - It previews unless told to apply. Both reports list each article under
 *   exactly what it gains and loses, which is what reversing it takes.
 * - Each article is read again just before its write. One whose tags have
 *   changed since the plan is skipped, not overwritten.
 * - Writes are paced under the key's limit and capped per call. Applying a
 *   change twice must equal applying it once, so repeating the same call
 *   carries on where the last one stopped. `checkChange` refuses the
 *   changes that would break this (A to B along with B to A).
 *
 * Tags match ignoring case, as find_by_tag does, and a tag the change
 * doesn't name is kept exactly as it is. Changing only a tag's case is a
 * replace.
 *
 * Nothing follows a tag when it changes. Collection blocks filter on its
 * old name, templates give it to new articles, and the create tools here
 * have some names built in. For tags taken away, the report checks the
 * templates and gives a reminder about the rest; finding the collections
 * would mean reading every page. It also flags what charter §6 asks about:
 * a tag that players would see for the first time.
 */

import { TEMPLATES_ROOT_ID, type LegendKeeperClient, type ResourceListItem } from "../lk/types";
import { uniqueTags } from "./create";
import type { ResourceIndex } from "./index";

/** At most 100 writes a minute, under the key's 120. */
const WRITE_SPACING_MS = 600;
/** The API's limit on one resource. */
const MAX_TAGS = 50;
const NOTHING_WRITTEN = "Nothing was written.";

/** Which articles. The criteria given must all hold, and at least one is needed. */
export interface Selection {
    resourceIds?: string[];
    /** Carrying these tags, ignoring case. */
    tagged?: string[];
    match: "any" | "all";
    /** Everything below this resource, not the resource itself. */
    under?: string;
    /** Lets `tagged` on its own match templates too. Ids and `under` reach them regardless. */
    includeTemplates?: boolean;
}

export interface TagChange {
    add: string[];
    remove: string[];
    /** Where an article carries `from`, `to` takes its place. Other articles are left alone. */
    replace: { from: string; to: string }[];
    /** The whole new list, instead of the other three. Empty clears every tag. */
    set?: string[];
}

export interface EditTagsInput {
    selection: Selection;
    change: TagChange;
    apply: boolean;
    /** The most articles to write in this call. */
    limit: number;
}

interface Planned {
    article: ResourceListItem;
    after: string[];
    gained: string[];
    lost: string[];
}

/** `index` must be fresh: an article whose tags differ from it is skipped. */
export async function editTags(lk: LegendKeeperClient, index: ResourceIndex, input: EditTagsInput): Promise<string> {
    const { change, apply, limit } = input;
    checkChange(change);
    const selected = selectArticles(index, input.selection);
    if (!selected.length) return `No articles match. ${NOTHING_WRITTEN}`;

    const planned = selected.map((article) => plan(article, change)).filter((p) => p !== undefined);
    const scope = `${selected.length} selected, ${planned.length} to change, ${selected.length - planned.length} already as asked`;
    if (!planned.length) return `${scope}. ${NOTHING_WRITTEN}`;

    const full = planned.filter((p) => p.after.length > MAX_TAGS);
    if (full.length) {
        throw new Error(
            `Over the limit of ${MAX_TAGS} tags: ${nameList(full.map((p) => p.article))}. ${NOTHING_WRITTEN}`,
        );
    }

    // From the whole plan, not just this call's batch.
    const notes = notesOn(index, planned);
    const noteList = notes.length ? `Notes on the whole change:\n${notes.map((note) => `- ${note}`).join("\n")}` : "";
    if (!apply) {
        return [
            `PREVIEW: ${scope}. ${NOTHING_WRITTEN} Call again with apply: true to make these changes` +
                (planned.length > limit ? `, ${limit} articles per call.` : "."),
            noteList,
            deltaList(planned),
        ]
            .filter(Boolean)
            .join("\n\n");
    }

    const written: Planned[] = [];
    const skipped: Planned[] = [];
    const pace = pacer(WRITE_SPACING_MS);
    let failure: string | undefined;
    for (const item of planned.slice(0, limit)) {
        const { article, after } = item;
        let writing = false;
        try {
            await pace();
            const current = await lk.getResource(article.id);
            if (!sameTags(current.tags, article.tags)) {
                skipped.push(item);
                continue;
            }
            writing = true;
            await lk.updateResource(article.id, { tags: after });
            written.push(item);
        } catch (err) {
            failure =
                `Stopped at ${article.name} (${article.id}), ` +
                (writing ? `whose write failed and should be checked (${describe(item)}): ` : "before writing it: ") +
                (err instanceof Error ? err.message : String(err));
            break;
        }
    }

    const left = planned.length - written.length;
    const report = [
        `${scope}. Changed ${written.length}; ${left} left.` +
            (left ? " Repeat the same call to continue; finished articles won't be changed again." : ""),
        failure ?? "",
        skipped.length
            ? `Skipped, because their tags changed during this call: ${nameList(skipped.map((p) => p.article))}`
            : "",
        noteList,
        written.length ? deltaList(written) : "",
    ]
        .filter(Boolean)
        .join("\n\n");
    if (failure) throw new Error(report);
    return report;
}

/** A function that resolves no sooner than `ms` after it last did. */
function pacer(ms: number): () => Promise<void> {
    let next = 0;
    return async () => {
        const wait = next - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        next = Date.now() + ms;
    };
}

// ---------------------------------------------------------------------------
// Selecting
// ---------------------------------------------------------------------------

/** The selected articles in tree order, or in the order of `resourceIds` when given. */
function selectArticles(index: ResourceIndex, selection: Selection): ResourceListItem[] {
    const { resourceIds, tagged, match, under, includeTemplates } = selection;
    if (!resourceIds?.length && !tagged?.length && !under) {
        throw new Error("Say which articles: give resourceIds, tagged or under.");
    }

    let found: ResourceListItem[];
    if (resourceIds?.length) {
        const missing = resourceIds.filter((id) => !index.get(id));
        if (missing.length) throw new Error(`Resources not found: ${missing.join(", ")}.`);
        found = [...new Set(resourceIds)].map((id) => index.get(id)!);
        if (under) {
            const below = new Set(descendants(index, under).map((r) => r.id));
            found = found.filter((r) => below.has(r.id));
        }
    } else if (under) {
        found = descendants(index, under);
    } else {
        found = [...index.inTreeOrder(), ...(includeTemplates ? index.inTreeOrder(TEMPLATES_ROOT_ID) : [])];
    }

    if (!tagged?.length) return found;
    const wanted = tagged.map((tag) => tag.toLowerCase());
    return found.filter((r) => {
        const have = new Set(r.tags.map((tag) => tag.toLowerCase()));
        return match === "all" ? wanted.every((tag) => have.has(tag)) : wanted.some((tag) => have.has(tag));
    });
}

function descendants(index: ResourceIndex, id: string): ResourceListItem[] {
    if (id !== TEMPLATES_ROOT_ID && !index.get(id)) throw new Error(`Resource not found: ${id}.`);
    return index.inTreeOrder(id);
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const has = (tags: string[], tag: string) => tags.some((t) => same(t, tag));
const sameTags = (a: string[], b: string[]) => a.length === b.length && a.every((tag, i) => tag === b[i]);

/** Refuses a change that is empty, contradicts itself, or would do something else when repeated. */
function checkChange({ add, remove, replace, set }: TagChange): void {
    const fail = (why: string) => new Error(`${why} ${NOTHING_WRITTEN}`);
    const partial = add.length + remove.length + replace.length > 0;
    if (set && partial) throw fail("`set` gives the whole list, so it can't be combined with add, remove or replace.");
    if (!set && !partial) throw fail("No change given: use add, remove, replace or set.");

    const taken = [...remove, ...replace.map((r) => r.from)];
    const twice = taken.find((tag, i) => has(taken.slice(0, i), tag));
    if (twice) throw fail(`"${twice}" is removed or replaced more than once.`);

    const conflict =
        add.find((tag) => has(taken, tag)) ??
        // A replace may give back only its own tag, to change its case.
        replace.find(({ from, to }) => has(taken, to) && !same(from, to))?.to;
    if (conflict) {
        throw fail(
            `"${conflict}" is both given and taken away, so repeating the call could change articles again. ` +
                "Use separate calls, finishing each before the next. To exchange two tags, go through a temporary name.",
        );
    }
}

/** The article's new tags, or undefined when it already has them. */
function plan(article: ResourceListItem, change: TagChange): Planned | undefined {
    const before = article.tags;
    const after = change.set ? uniqueTags(change.set) : changed(before, change);
    if (sameTags(before, after)) return undefined;
    return {
        article,
        after,
        gained: after.filter((tag) => !before.includes(tag)),
        lost: before.filter((tag) => !after.includes(tag)),
    };
}

/** Not `uniqueTags`: repeats among the tags the change doesn't name are left alone. */
function changed(before: string[], { add, remove, replace }: TagChange): string[] {
    const replacement = (tag: string) => replace.find(({ from }) => same(from, tag))?.to;
    const kept = before.filter((tag) => !has(remove, tag) && replacement(tag) === undefined);
    const after: string[] = [];
    for (const tag of before) {
        if (has(remove, tag)) continue;
        const to = replacement(tag);
        if (to === undefined) after.push(tag);
        else if (!has(kept, to) && !has(after, to)) after.push(to);
    }
    for (const tag of add) if (!has(after, tag)) after.push(tag);
    return after;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/** "+Level 3, −3rd" */
function describe({ gained, lost }: Planned): string {
    return [...gained.map((tag) => `+${tag}`), ...lost.map((tag) => `−${tag}`)].join(", ") || "same tags, rearranged";
}

/** Articles grouped by what they gain and lose. */
function deltaList(planned: Planned[]): string {
    return [...groupBy(planned, describe)]
        .map(([delta, members]) => `**${delta}** (${members.length}): ${nameList(members.map((m) => m.article))}`)
        .join("\n\n");
}

/** What the change means beyond the articles it touches. */
function notesOn(index: ResourceIndex, planned: Planned[]): string[] {
    const notes: string[] = [];
    const usage = index.tagUsage();
    const gained = new Set(planned.flatMap((p) => p.gained));
    const lost = new Set(planned.flatMap((p) => p.lost));

    for (const tag of gained) {
        const used = usage.find((u) => u.tag === tag);
        if (!used) {
            const variant = usage.find((u) => same(u.tag, tag) && !lost.has(u.tag));
            notes.push(
                `"${tag}" is new to the wiki.` +
                    (variant ? ` It differs only in case from "${variant.tag}" (on ${variant.count}).` : ""),
            );
        }
        const shown = planned.filter(
            (p) =>
                p.gained.includes(tag) && !index.isTemplate(p.article.id) && index.isPlayerVisible(p.article.id),
        ).length;
        if (shown && !used?.playerVisible) {
            notes.push(
                `Players would see "${tag}" for the first time, on ${shown} of these articles` +
                    (used ? ` (it is on ${used.count} now, all hidden)` : "") +
                    ". Charter §6: its name must be player-safe.",
            );
        }
    }

    const after = new Map(planned.map((p) => [p.article.id, p.after]));
    const carriers = (articles: ResourceListItem[], tag: string) =>
        articles.filter((r) => (after.get(r.id) ?? r.tags).includes(tag));
    const articles = index.inTreeOrder();
    const templates = index.inTreeOrder(TEMPLATES_ROOT_ID);
    for (const tag of lost) {
        notes.push(`Once done, "${tag}" is left on ${carriers(articles, tag).length} articles.`);
        const stale = carriers(templates, tag);
        if (stale.length) {
            notes.push(`Templates that would still carry "${tag}", and pass it to copies: ${nameList(stale)}.`);
        }
    }
    if (lost.size) {
        notes.push(
            "Not checked: tag collections (Spell Lists, the DM Dashboard, Field Notes) and this server's create " +
                "tools don't follow tag changes. Any that rely on a tag taken away here need updating separately.",
        );
    }
    return notes;
}

/** "Fireball (u52g0ctg), Fly (…)": names with ids, compact enough for long groups. */
function nameList(articles: { id: string; name: string }[]): string {
    return articles.map((r) => `${r.name} (${r.id})`).join(", ");
}

/** Items grouped by label, in the order they arrive. */
function groupBy<T>(items: T[], label: (item: T) => string): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const key = label(item);
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
    }
    return groups;
}
