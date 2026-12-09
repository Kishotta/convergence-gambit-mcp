/**
 * edit_properties — the properties of an article's sidebar or of an infobox
 * on one of its pages: add one, set its content, retitle, hide or reveal
 * it, remove it.
 *
 * edit_page can't do this. An infobox is one block whose rows are
 * properties, and markdown has no way to say "property"; read_article
 * prints them unmarked by block ids for that reason. With `blockIds` it now
 * marks each property `⟦property id⟧`, and this tool takes those ids.
 *
 * Both hosts share one API shape, with one difference that matters here:
 * an infobox is page content, so its writes are guarded by the page's
 * document version, exactly as edit_page's are, and the call must quote
 * the version it read. A sidebar property has no version to guard with;
 * the operations are planned from a fresh read instead.
 *
 * Content is set per kind, the way the app shows it:
 *
 * - text (`textField`): markdown, composed as edit_page composes it.
 * - rows (`keyValue`, the "Type: Tavern" rows): addressed by key, ignoring
 *   case; an existing row keeps its key as spelled. Setting merges: a key that exists gets the new value, a new key
 *   is appended, a null value removes the row, and rows not named are kept.
 *   `replaceAll` makes the given rows the whole list instead. Values are
 *   one line of inline markdown, mentions included.
 * - links (`resourceLink`): a list of article ids, replaced whole.
 * - image: a web image, copied into the asset library first, because an
 *   image only accepts a URL of one of the project's own assets.
 *
 * Secrecy is explicit, as in edit_page. Every operation reports the layer
 * its content lands in: a hidden property is DM-only whatever else holds;
 * otherwise it is as visible as its article, its tab and (for an infobox)
 * any secret block around it. Unhiding a property is a reveal and is
 * reported as one.
 *
 * Like edit_page, a batch is not atomic: everything that can be checked is
 * checked, and any image fetched, before the first write; after that the
 * operations apply in order and stop at the first failure, and the error
 * says what landed.
 */

import type {
    Block,
    LegendKeeperClient,
    PropertyBlock,
    PropertyCreate,
    PropertyHost,
    PropertyUpdate,
    Resource,
    Run,
} from "../lk/types";
import { fetchImage } from "./create";
import { composeForWrite, composeLineForWrite } from "./edit";
import type { ResourceIndex } from "./index";
import { renderProperty } from "./render";

/** The kinds of property this tool writes, by the names the tool uses. */
export const PROPERTY_KINDS = ["text", "rows", "links", "image"] as const;
export type PropertyKind = (typeof PROPERTY_KINDS)[number];
const API_KIND: Record<PropertyKind, PropertyBlock["kind"]> = {
    text: "textField",
    rows: "keyValue",
    links: "resourceLink",
    image: "image",
};

export interface RowValue {
    key: string;
    /** Inline markdown; null removes the row. */
    value: string | null;
}

export type PropertyOperation =
    | {
          op: "add";
          kind: PropertyKind;
          title: string;
          markdown?: string;
          rows?: RowValue[];
          resourceIds?: string[];
          imageUrl?: string;
          alt?: string;
          hidden?: boolean;
          titleHidden?: boolean;
          after?: string;
          before?: string;
      }
    | { op: "set_text"; propertyId: string; markdown: string }
    | { op: "set_rows"; propertyId: string; rows: RowValue[]; replaceAll?: boolean }
    | { op: "set_links"; propertyId: string; resourceIds: string[] }
    | { op: "set_image"; propertyId: string; imageUrl: string; alt?: string }
    | { op: "update"; propertyId: string; title?: string; titleHidden?: boolean; hidden?: boolean }
    | { op: "remove"; propertyId: string };

export interface EditPropertiesInput {
    resourceId: string;
    /** With `infoboxId`: the page tab holding the infobox. Without both: the sidebar. */
    documentId?: string;
    infoboxId?: string;
    /** The tab's document version, for an infobox. */
    version?: string;
    operations: PropertyOperation[];
}

/** An operation checked and ready to send. */
type Step =
    | { op: "create"; property: PropertyCreate; summary: string }
    | { op: "update"; target: PropertyBlock; changes: PropertyUpdate; summary: string }
    | { op: "delete"; target: PropertyBlock };

const NOTHING_WRITTEN = "Nothing was written.";
/** Where images set through this tool are stored in the asset library. */
const IMAGE_FOLDER = "Article Images";

/** Applies the operations in order and returns a report of each, in markdown. */
export async function editProperties(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    input: EditPropertiesInput,
): Promise<string> {
    const resource = await lk.getResource(input.resourceId);
    const { host, version, place, ...located } = await locateHost(lk, resource, input);
    // A snapshot: the report shows what each property was, whatever the client does with what it returned.
    const properties = structuredClone(located.properties);

    const steps = await plan(lk, index, resource, properties, input.operations);
    const was = (property: PropertyBlock) =>
        renderProperty(property, { audience: "dm", index, concealed: true, leaks: new Map() });
    const layer = (hidden: boolean | undefined) => layerOf(hidden, place, index, resource);

    let current = version;
    let writes = 0;
    const report: string[] = [];
    for (const [i, step] of steps.entries()) {
        try {
            if (step.op === "create") {
                const created = await lk.createProperty(host, step.property, current);
                current = created.version ?? current;
                writes++;
                report.push(`${i + 1}. Added ⟦property ${created.id}⟧, ${step.summary}: ${layer(step.property.isHidden)}.`);
            } else if (step.op === "update") {
                const updated = await lk.updateProperty(host, step.target.id!, step.changes, current);
                current = updated.version ?? current;
                writes++;
                const hidden = step.changes.isHidden ?? step.target.isHidden;
                const reveal = step.target.isHidden && step.changes.isHidden === false ? "REVEALED, it was hidden. Now " : "";
                report.push(
                    `${i + 1}. Updated ⟦property ${step.target.id}⟧, ${step.summary}: ${reveal}${layer(hidden)}. ` +
                        `It was:\n\n${was(step.target)}`,
                );
            } else {
                const deleted = await lk.deleteProperty(host, step.target.id!, current);
                writes++;
                // A delete may answer without a version; then only a read has it.
                current =
                    deleted.version ??
                    ("infoboxId" in host ? (await lk.getDocumentBlocks(host.resourceId, host.documentId)).version : current);
                report.push(`${i + 1}. Removed ⟦property ${step.target.id}⟧. It was:\n\n${was(step.target)}`);
            }
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            if (!writes) throw new Error(`Operation ${i + 1} failed: ${reason}. ${NOTHING_WRITTEN}`);
            const summary = [
                `Operation ${i + 1} of ${steps.length} failed: ${reason}.`,
                `Earlier operations (${i}) applied and are reported below.`,
                i + 1 < steps.length ? "The ones after it were not attempted." : "",
                "Read the article again before retrying.",
            ];
            throw new Error([summary.filter(Boolean).join(" "), ...report].join("\n\n"));
        }
    }
    return report.join("\n\n");
}

/** Where an infobox sits, for saying who can see what's written into it. */
interface Place {
    tabName?: string;
    tabHidden: boolean;
    inSecret: boolean;
}

async function locateHost(
    lk: LegendKeeperClient,
    resource: Resource,
    input: EditPropertiesInput,
): Promise<{ host: PropertyHost; properties: PropertyBlock[]; version?: string; place: Place }> {
    const { documentId, infoboxId } = input;
    if (documentId === undefined && infoboxId === undefined) {
        if (input.version !== undefined) {
            throw new Error(`Sidebar properties have no document version; leave \`version\` out. ${NOTHING_WRITTEN}`);
        }
        return {
            host: { resourceId: resource.id },
            properties: resource.properties,
            place: { tabHidden: false, inSecret: false },
        };
    }
    if (documentId === undefined || infoboxId === undefined) {
        throw new Error(
            `An infobox is named by both documentId (its tab) and infoboxId (its block id); ` +
                `give neither for the sidebar. ${NOTHING_WRITTEN}`,
        );
    }
    const doc = resource.documents.find((d) => d.id === documentId);
    if (!doc) {
        throw new Error(
            `Document ${documentId} is not a tab of ${resource.name}. Tabs: ` +
                resource.documents.map((d) => `${d.name} (${d.id})`).join(", ") +
                `. ${NOTHING_WRITTEN}`,
        );
    }
    if (input.version === undefined) {
        throw new Error(
            `An infobox is page content: pass the tab's document version from read_article with blockIds. ${NOTHING_WRITTEN}`,
        );
    }
    const page = await lk.getDocumentBlocks(resource.id, documentId);
    if (page.version !== input.version) {
        throw new Error(
            `Tab "${doc.name}" has changed since version ${input.version} (it is now ${page.version}). ` +
                `Read it again with read_article and blockIds, then retry. ${NOTHING_WRITTEN}`,
        );
    }
    const found = findBlock(page.blocks, infoboxId);
    if (!found) throw new Error(`There is no block ${infoboxId} in tab "${doc.name}". ${NOTHING_WRITTEN}`);
    if (found.block.kind !== "infobox") {
        throw new Error(
            `Block ${infoboxId} is a ${found.block.kind}, not an infobox; edit it with edit_page. ${NOTHING_WRITTEN}`,
        );
    }
    return {
        host: { resourceId: resource.id, documentId, infoboxId },
        properties: found.block.rows,
        version: page.version,
        place: { tabName: doc.name, tabHidden: doc.isHidden, inSecret: found.inSecret },
    };
}

function findBlock(blocks: Block[], id: string, inSecret = false): { block: Block; inSecret: boolean } | undefined {
    for (const block of blocks) {
        if (block.id === id) return { block, inSecret };
        if ("children" in block && block.children) {
            const found = findBlock(block.children as Block[], id, inSecret || block.kind === "secret");
            if (found) return found;
        }
    }
    return undefined;
}

/**
 * Checks every operation and builds its request, so that a mistake fails
 * before anything is written. Images are fetched and stored here too.
 */
async function plan(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    resource: Resource,
    properties: PropertyBlock[],
    operations: PropertyOperation[],
): Promise<Step[]> {
    const removed = new Set<string>();
    const steps: Step[] = [];

    for (const [i, operation] of operations.entries()) {
        const fail = (why: string) => new Error(`Operation ${i + 1} (${operation.op}): ${why}. ${NOTHING_WRITTEN}`);
        const attempt = <T>(fn: () => T): T => {
            try {
                return fn();
            } catch (err) {
                throw fail(err instanceof Error ? err.message : String(err));
            }
        };
        const resolve = (id: string): PropertyBlock => {
            const property = properties.find((p) => p.id === id);
            if (!property) {
                throw fail(
                    `there is no property ${id} here. Properties: ` +
                        (properties.map((p) => `${p.title ?? p.kind} (${p.id})`).join(", ") || "none"),
                );
            }
            if (removed.has(id)) throw fail(`property ${id} is removed by an earlier operation in this call`);
            return property;
        };
        const expect = (property: PropertyBlock, kind: PropertyKind) => {
            if (property.kind !== API_KIND[kind]) {
                throw fail(`property ${property.id} ("${property.title}") is a ${property.kind}, not a ${API_KIND[kind]}`);
            }
        };
        const links = (ids: string[]) =>
            ids.map((resourceId) => {
                if (!index.get(resourceId)) throw fail(`there is no article ${resourceId}`);
                return { resourceId };
            });
        const image = async (url: string, alt: string | undefined) => {
            const fetched = await fetchImage(url).catch((err) => {
                throw fail(err instanceof Error ? err.message.replace(/ Nothing was created\.$/, "") : String(err));
            });
            const name = alt ?? `${resource.name} image`;
            const stored = await lk.uploadImage({ ...fetched, name, folder: IMAGE_FOLDER });
            return { url: stored.url, alt: name };
        };

        switch (operation.op) {
            case "add": {
                const { kind, title } = operation;
                const anchor = operation.after ?? operation.before;
                if (operation.after !== undefined && operation.before !== undefined) {
                    throw fail("give at most one of `after` and `before`");
                }
                if (anchor !== undefined) resolve(anchor);
                const given = {
                    text: operation.markdown,
                    rows: operation.rows,
                    links: operation.resourceIds,
                    image: operation.imageUrl,
                };
                if (given[kind] === undefined) {
                    const field = { text: "markdown", rows: "rows", links: "resourceIds", image: "imageUrl" }[kind];
                    throw fail(`a ${kind} property needs \`${field}\``);
                }
                const extra = Object.entries(given).filter(([k, v]) => k !== kind && v !== undefined);
                if (extra.length) throw fail(`a ${kind} property takes no ${extra.map(([k]) => k).join(" or ")}`);

                const envelope = {
                    title,
                    isTitleHidden: operation.titleHidden,
                    isHidden: operation.hidden ?? false,
                    after: operation.after,
                    before: operation.before,
                };
                let property: PropertyCreate;
                if (kind === "text") {
                    property = { kind: "textField", children: attempt(() => composeForWrite(operation.markdown!)), ...envelope };
                } else if (kind === "rows") {
                    const rows = operation.rows!.map((row) => {
                        if (row.value === null) throw fail(`a new property has no row "${row.key}" to remove`);
                        return { key: row.key, content: attempt(() => composeLineForWrite(row.value!)) };
                    });
                    property = { kind: "keyValue", rows, ...envelope };
                } else if (kind === "links") {
                    property = { kind: "resourceLink", items: links(operation.resourceIds!), ...envelope };
                } else {
                    property = { kind: "image", ...(await image(operation.imageUrl!, operation.alt)), ...envelope };
                }
                steps.push({ op: "create", property, summary: `a ${kind} property titled "${title}"` });
                break;
            }
            case "set_text": {
                const target = resolve(operation.propertyId);
                expect(target, "text");
                const children = attempt(() => composeForWrite(operation.markdown));
                steps.push({ op: "update", target, changes: { children }, summary: "new text" });
                break;
            }
            case "set_rows": {
                const target = resolve(operation.propertyId);
                expect(target, "rows");
                const rows = mergeRows(
                    (target as Extract<PropertyBlock, { kind: "keyValue" }>).rows,
                    operation.rows,
                    operation.replaceAll ?? false,
                    fail,
                    (value) => attempt(() => composeLineForWrite(value)),
                );
                steps.push({ op: "update", target, changes: { rows: rows.rows }, summary: rows.summary });
                break;
            }
            case "set_links": {
                const target = resolve(operation.propertyId);
                expect(target, "links");
                const items = links(operation.resourceIds);
                steps.push({ op: "update", target, changes: { items }, summary: `${items.length} link(s)` });
                break;
            }
            case "set_image": {
                const target = resolve(operation.propertyId);
                expect(target, "image");
                const changes = await image(operation.imageUrl, operation.alt);
                steps.push({ op: "update", target, changes, summary: "a new image" });
                break;
            }
            case "update": {
                const target = resolve(operation.propertyId);
                const changes: PropertyUpdate = {
                    title: operation.title,
                    isTitleHidden: operation.titleHidden,
                    isHidden: operation.hidden,
                };
                const named = Object.entries(changes).filter(([, v]) => v !== undefined);
                if (!named.length) throw fail("give at least one of `title`, `titleHidden` and `hidden`");
                const summary = named
                    .map(([k, v]) => ({ title: `title "${v}"`, isTitleHidden: `title ${v ? "not shown" : "shown"}`, isHidden: v ? "hidden" : "unhidden" })[k])
                    .join(", ");
                steps.push({ op: "update", target, changes: Object.fromEntries(named), summary });
                break;
            }
            case "remove": {
                const target = resolve(operation.propertyId);
                removed.add(operation.propertyId);
                steps.push({ op: "delete", target });
                break;
            }
        }
    }
    return steps;
}

type KeyValueRow = Extract<PropertyBlock, { kind: "keyValue" }>["rows"][number];

/**
 * A key-value property's rows after a set. Rows keep their ids, so the app
 * sees an edit rather than a delete and a re-add. The list is sent in
 * order, without ranks, so its order is the order written.
 */
function mergeRows(
    current: KeyValueRow[],
    given: RowValue[],
    replaceAll: boolean,
    fail: (why: string) => Error,
    compose: (value: string) => Run[],
): { rows: KeyValueRow[]; summary: string } {
    const norm = (key: string) => key.trim().toLowerCase();
    const seen = new Set<string>();
    for (const row of given) {
        if (seen.has(norm(row.key))) throw fail(`row "${row.key}" is given twice`);
        seen.add(norm(row.key));
    }
    const find = (key: string) => {
        const matches = current.filter((row) => norm(row.key) === norm(key));
        if (matches.length > 1) throw fail(`the property has ${matches.length} rows keyed "${key}"; edit it in the app`);
        return matches[0];
    };
    const strip = ({ rank, ...row }: KeyValueRow): KeyValueRow => row;

    const changes = { set: 0, added: 0, removed: 0 };
    let rows: KeyValueRow[];
    if (replaceAll) {
        rows = given.map((row) => {
            if (row.value === null) throw fail(`with replaceAll, leave row "${row.key}" out rather than giving it null`);
            const existing = find(row.key);
            if (existing) changes.set++;
            else changes.added++;
            return { ...(existing?.id ? { id: existing.id } : {}), key: existing?.key ?? row.key, content: compose(row.value) };
        });
        changes.removed = current.length - changes.set;
    } else {
        rows = current.map(strip);
        for (const row of given) {
            const existing = find(row.key);
            if (row.value === null) {
                if (!existing) throw fail(`there is no row "${row.key}" to remove`);
                rows = rows.filter((r) => norm(r.key) !== norm(row.key));
                changes.removed++;
            } else if (existing) {
                // The row keeps its key as spelled; only its value changes.
                rows = rows.map((r) => (norm(r.key) === norm(row.key) ? { ...r, content: compose(row.value!), text: undefined } : r));
                changes.set++;
            } else {
                rows.push({ key: row.key, content: compose(row.value) });
                changes.added++;
            }
        }
    }
    rows = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as KeyValueRow);
    const summary =
        Object.entries(changes)
            .filter(([, n]) => n)
            .map(([what, n]) => `${n} row(s) ${what}`)
            .join(", ") || "no row changes";
    return { rows, summary };
}

/** Which layer a property's content is in, said the same way every time. */
function layerOf(hidden: boolean | undefined, place: Place, index: ResourceIndex, resource: Resource): string {
    if (hidden) return "DM-ONLY, a hidden property";
    const where = place.tabName === undefined ? "the sidebar" : `an infobox in tab "${place.tabName}"`;
    if (place.inSecret) return `SECRET, ${where} inside a secret block`;
    if (place.tabHidden) return `DM-ONLY until revealed, ${where}, which is a hidden tab`;
    if (!index.isPlayerVisible(resource.id)) return `DM-ONLY until revealed, ${where} of an article hidden from players`;
    return `PLAYER-FACING, ${where} of an article players can see`;
}
