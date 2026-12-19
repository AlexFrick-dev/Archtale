import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { XMLBuilder, XMLParser } from "fast-xml-parser";
import { DEFAULT_LINK_TYPE, relationId, relationKey, type Block, type Element, type Relation } from "./parse.js";

const WIDTH = 140;
const HEIGHT = 60;
const GAP = 120;
const PARALLEL_EDGE_GAP = 32;
const EDGE_LABEL_LIMIT = 25;

const NODE_STYLE = "rounded=1;whiteSpace=wrap;html=1;";
const EDGE_STYLE = "rounded=0;html=1;endArrow=block;";
const ANCHOR_STYLE = "group;";
const BACKGROUND_ID = "archtale:background";
const DEFAULT_GRID_SIZE = 10;
const MAJOR_GRID_STEPS = 4; // В draw.io каждая четвёртая линия сетки выделена.
const BACKGROUND_STYLE =
  "rounded=0;whiteSpace=wrap;html=1;fillStyle=dashed;fillColor=light-dark(#E5E5E5,#969696);gradientColor=none;strokeColor=#E5E5E5;";

export const DEFAULT_TYPE = "default";

const ATTRS = ":@";
const CONTENT = /\scontent="([^"]*)"/;

// Дерево fast-xml-parser в режиме preserveOrder: { tag: children, ":@": attrs }.
type XmlNode = Record<string, any>;

const xmlOptions = { ignoreAttributes: false, attributeNamePrefix: "", preserveOrder: true };
// htmlEntities включает декодирование числовых ссылок, в том числе переноса &#xa; из draw.io.
const parser = new XMLParser({ ...xmlOptions, parseTagValue: false, parseAttributeValue: false, htmlEntities: true });
const builder = new XMLBuilder({ ...xmlOptions, suppressEmptyNode: true, suppressBooleanAttributes: false });

export interface MergeResult {
  svg: string;
  needsLayout: string[];
  removed: string[];
}

/** Содержимое файла типа: всё, что нарисовано, и его габариты. */
export interface Figure {
  cells: XmlNode[];
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MergeOptions {
  figures?: Map<string, Figure>;
  /** Стиль по умолчанию для новых стрелок без типа. */
  edgeStyle?: string;
  edgeStyles?: ReadonlyMap<string, string>;
}

const escapeAttr = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const unescapeAttr = (text: string) =>
  text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const tagOf = (node: XmlNode) => Object.keys(node).find((key) => key !== ATTRS)!;
const child = (node: XmlNode, tag: string): XmlNode =>
  node[tagOf(node)].find((c: XmlNode) => tagOf(c) === tag);
const cellOf = (node: XmlNode): XmlNode => (tagOf(node) === "mxCell" ? node : child(node, "mxCell"));
const cellAttrs = (node: XmlNode): Record<string, string> => cellOf(node)[ATTRS] ?? {};
const geometryAttrs = (cell: XmlNode): Record<string, string> | undefined =>
  child(cellOf(cell), "mxGeometry")?.[ATTRS];

/** Обёртка `object` нужна, чтобы хранить свойства: у голого mxCell их нет. */
function asObject(node: XmlNode): void {
  if (tagOf(node) !== "mxCell") return;
  const { id, value, ...rest } = node[ATTRS];
  node.object = [{ mxCell: node.mxCell, [ATTRS]: rest }];
  delete node.mxCell;
  node[ATTRS] = { label: value ?? "", id };
}

function makeCell(id: string, cell: Record<string, string>, geometry: Record<string, string>): XmlNode {
  return {
    object: [{ mxCell: [{ mxGeometry: [], [ATTRS]: { ...geometry, as: "geometry" } }], [ATTRS]: cell }],
    [ATTRS]: { label: "", id, "model-id": id },
  };
}

/** Новый файл диаграммы с первой страницей без ячеек. */
function emptyFile(id: string, cells: XmlNode[] = []): XmlNode[] {
  const root = [
    { mxCell: [], [ATTRS]: { id: "0" } },
    { mxCell: [], [ATTRS]: { id: "1", parent: "0" } },
    ...cells,
  ];
  return [
    {
      mxfile: [
        {
          diagram: [{ mxGraphModel: [{ root }] }],
          [ATTRS]: { id, name: id },
        },
      ],
    },
  ];
}

function readFile(svg: string): XmlNode[] {
  const match = CONTENT.exec(svg);
  if (!match) throw new Error("в файле нет атрибута content с диаграммой");
  const tree: XmlNode[] = parser.parse(unescapeAttr(match[1]));
  const page = tree.find((n) => tagOf(n) === "mxfile")?.mxfile.find((n: XmlNode) => tagOf(n) === "diagram");
  if (!page) throw new Error("в файле нет страницы диаграммы");
  const text = page.diagram.find((n: XmlNode) => tagOf(n) === "#text");
  if (text) {
    // draw.io может сохранить страницу сжатой. Записываем её всегда несжатой.
    const inflated = inflateRawSync(Buffer.from(text["#text"].trim(), "base64")).toString();
    page.diagram = parser.parse(decodeURIComponent(inflated));
  }
  return tree;
}

const pageGraph = (tree: XmlNode[]): XmlNode => {
  const page = tree.find((n) => tagOf(n) === "mxfile")!.mxfile.find((n: XmlNode) => tagOf(n) === "diagram");
  return page.diagram.find((n: XmlNode) => tagOf(n) === "mxGraphModel");
};
const pageRoot = (tree: XmlNode[]): XmlNode => child(pageGraph(tree), "root");

const serialize = (tree: XmlNode[], existing?: string) => {
  // В XML-атрибуте обычный перевод строки при чтении превращается в пробел.
  const content = escapeAttr(builder.build(tree).replace(/\n/g, "&#xa;"));
  return existing
    ? existing.replace(CONTENT, () => ` content="${content}"`)
    : `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" content="${content}"></svg>\n`;
};

/** При экспорте draw.io может выключить сетку. Оставляем его картинку и исходную модель схемы. */
export function restoreDiagram(rendered: string, source: string): string {
  const content = CONTENT.exec(source);
  if (!content || !CONTENT.test(rendered)) throw new Error("в SVG нет атрибута content с диаграммой");
  return rendered.replace(CONTENT, () => content[0]);
}

/** Ячейка и все её потомки. */
function withDescendants(id: string, cells: XmlNode[]): Set<string> {
  const ids = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const cell of cells) {
      if (cellAttrs(cell).parent && ids.has(cellAttrs(cell).parent) && !ids.has(cell[ATTRS].id)) {
        ids.add(cell[ATTRS].id);
        grew = true;
      }
    }
  }
  return ids;
}

function geometryOf(cell: XmlNode) {
  const g = geometryAttrs(cell) ?? {};
  return {
    x: Number(g.x ?? 0),
    y: Number(g.y ?? 0),
    width: Number(g.width ?? WIDTH),
    height: Number(g.height ?? HEIGHT),
  };
}

function overlapsAny(cells: XmlNode[], x: number, y: number, size: { width: number; height: number }) {
  return cells.some((c) => {
    const g = geometryOf(c);
    return x < g.x + g.width && g.x < x + size.width && y < g.y + g.height && g.y < y + size.height;
  });
}

/** Простое размещение: правее источника или левее цели, при занятом месте — ниже. */
function placeNew(element: Element, block: Block, cells: XmlNode[], size: { width: number; height: number }) {
  const topLevel = cells.filter((c) => cellAttrs(c).parent === "1" && cellAttrs(c).vertex === "1");
  const find = (id: string) => topLevel.find((c) => c[ATTRS].id === id);
  const source = block.relations.map((r) => (r.to === element.id ? find(r.from) : undefined)).find(Boolean);
  const target = block.relations.map((r) => (r.from === element.id ? find(r.to) : undefined)).find(Boolean);

  let x: number;
  let y: number;
  if (source) {
    const g = geometryOf(source);
    x = g.x + g.width + GAP;
    y = g.y;
  } else if (target) {
    const g = geometryOf(target);
    x = g.x - size.width - GAP;
    y = g.y;
  } else {
    x = topLevel.reduce((max, c) => Math.max(max, geometryOf(c).x + geometryOf(c).width + GAP), 0);
    y = 0;
  }
  while (overlapsAny(topLevel, x, y, size)) y += size.height + GAP;
  return { x, y };
}

/** Переносы нужны только на рисунке. Идентификатор связи зависит от исходной подписи. */
function wrapEdgeLabel(label: string): string {
  const chars = Array.from(label);
  const lines: string[] = [];
  let start = 0;
  while (chars.length - start > EDGE_LABEL_LIMIT) {
    let end = start + EDGE_LABEL_LIMIT;
    while (end > start && !/\s/.test(chars[end])) end--;
    if (end === start) end = start + EDGE_LABEL_LIMIT;
    lines.push(chars.slice(start, end).join("").trimEnd());
    start = end;
    while (start < chars.length && /\s/.test(chars[start])) start++;
  }
  lines.push(chars.slice(start).join(""));
  return lines.join("\n");
}

function identifyRelations(relations: Relation[]) {
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  const unique = relations.filter((relation) => {
    if (relation.id !== undefined) return true;
    const key = relationKey(relation);
    if (seen.has(key)) return false;
    seen.add(key);
    const baseId = relationId(relation);
    counts.set(baseId, (counts.get(baseId) ?? 0) + 1);
    return true;
  });
  return unique.map((relation) => {
    const baseId = relationId(relation);
    if (relation.id !== undefined) return { relation, id: baseId };

    const hash = createHash("sha256").update(relation.label ?? "").digest("hex").slice(0, 16);
    const parallelId = `${baseId}#${hash}`;
    return counts.get(baseId)! > 1
      ? { relation, id: parallelId, alternateId: baseId }
      : { relation, id: baseId, alternateId: parallelId };
  });
}

function assertUniqueIds(block: Block, relationIds: string[]): void {
  const seen = new Set(block.elements.map((e) => e.id));
  for (const id of relationIds) {
    if (seen.has(id)) throw new Error(`блок ${block.id}: повторяется id «${id}», задайте связи [id]`);
    seen.add(id);
  }
}

/** Файл нового типа: простая фигура с подписью, дальше её рисует человек. */
export function newFigureSvg(type: string): string {
  const shape = {
    mxCell: [
      {
        mxGeometry: [],
        [ATTRS]: { x: "0", y: "0", width: String(WIDTH), height: String(HEIGHT), as: "geometry" },
      },
    ],
    [ATTRS]: { id: "shape", value: "%caption%", style: NODE_STYLE, vertex: "1", parent: "1" },
  };
  return serialize(emptyFile(type, [shape]));
}

/** Файл стиля стрелок: одна стрелка без концов, дальше её настраивает человек. */
export function newLinkSvg(type = DEFAULT_LINK_TYPE, style = EDGE_STYLE): string {
  const point = (x: number, as: string) => ({ mxPoint: [], [ATTRS]: { x: String(x), y: "30", as } });
  const link = {
    mxCell: [
      {
        mxGeometry: [point(0, "sourcePoint"), point(WIDTH, "targetPoint")],
        [ATTRS]: { relative: "1", as: "geometry" },
      },
    ],
    // Подпись-образец: без неё в draw.io нечего настраивать. На схемы текст не переносится.
    [ATTRS]: { id: "link", value: "подпись", style, edge: "1", parent: "1" },
  };
  return serialize(emptyFile(type, [link]));
}

/** Берёт из файла только стиль: подпись и концы стрелки задаёт модель. */
export function readLinkStyle(svg: string): string {
  const root: XmlNode[] = pageRoot(readFile(svg)).root;
  const edges = root.filter((c) => cellAttrs(c).edge === "1");
  if (edges.length !== 1) throw new Error(`в файле стиля нужна ровно одна стрелка, найдено: ${edges.length}`);
  return cellAttrs(edges[0]).style ?? "";
}

/** Свойство, отличающееся от прошлого шаблона, считается ручной правкой. */
function syncLinkStyle(current: string, previous: string, next: string): string {
  if (previous === next) return current;
  if (current === previous) return next;

  const entries = (style: string) => {
    const properties = new Map<string, string>();
    for (const token of style.split(";").filter(Boolean)) {
      const equals = token.indexOf("=");
      const key = equals === -1 ? token : token.slice(0, equals + 1);
      properties.set(key, token);
    }
    return properties;
  };
  const actual = entries(current);
  const before = entries(previous);
  const after = entries(next);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (actual.get(key) !== before.get(key)) continue;
    const token = after.get(key);
    if (token === undefined) actual.delete(key);
    else actual.set(key, token);
  }
  // В draw.io начальная «;» отключает наследование стандартного стиля.
  const skipDefault = current.startsWith(";") === previous.startsWith(";")
    ? next.startsWith(";")
    : current.startsWith(";");
  const style = [...actual.values()].join(";");
  return `${skipDefault ? ";" : ""}${style}${style ? ";" : ""}`;
}

/** Читает файл типа: все ячейки, кроме служебных и слоёв. Габариты — по фигурам верхнего уровня. */
export function readFigure(svg: string): Figure {
  const all: XmlNode[] = pageRoot(readFile(svg)).root;
  const cells = all.filter((c) => {
    const parent = cellAttrs(c).parent;
    return parent !== undefined && parent !== "0";
  });
  const ids = new Set(cells.map((c) => c[ATTRS].id));
  const top = cells
    .filter((c) => !ids.has(cellAttrs(c).parent) && cellAttrs(c).vertex === "1")
    .map(geometryOf);
  if (!top.length) throw new Error("в файле типа нет ни одной фигуры");
  const x = Math.min(...top.map((g) => g.x));
  const y = Math.min(...top.map((g) => g.y));
  return {
    cells,
    x,
    y,
    width: Math.max(...top.map((g) => g.x + g.width)) - x,
    height: Math.max(...top.map((g) => g.y + g.height)) - y,
  };
}

const round = (value: number) => String(Math.round(value * 100) / 100);

/** Убираем фон на время раскладки, иначе он занимает всё свободное место между фигурами. */
function takeBackground(cells: XmlNode[]): XmlNode | undefined {
  let index = cells.findIndex((c) => c[ATTRS]?.id === BACKGROUND_ID);
  if (index < 0) {
    // На старых схемах такой же прямоугольник мог быть нарисован вручную.
    index = cells.findIndex((c) => cellAttrs(c).parent === "1");
    if (index < 0) return;
    const cell = cells[index];
    const attrs = cellAttrs(cell);
    if (!cell.mxCell || attrs.vertex !== "1" || attrs.value || attrs.style !== BACKGROUND_STYLE) return;
  }
  return cells.splice(index, 1)[0];
}

/** Учитываем фигуры верхнего уровня и изгибы стрелок, включая ручные. */
function diagramBounds(cells: XmlNode[]) {
  const layers = new Set(cells.filter((c) => cellAttrs(c).parent === "0").map((c) => c[ATTRS].id));
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const include = (x: number, y: number, width = 0, height = 0) => {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  };
  for (const cell of cells) {
    const attrs = cellAttrs(cell);
    if (!layers.has(attrs.parent)) continue;
    if (attrs.vertex === "1") {
      const { x, y, width, height } = geometryOf(cell);
      include(x, y, width, height);
    }
    if (attrs.edge !== "1") continue;
    const geometry = child(cellOf(cell), "mxGeometry");
    for (const part of geometry?.mxGeometry ?? []) {
      const { as, x = 0, y = 0 } = part[ATTRS] ?? {};
      if (as === "points") {
        for (const point of part.Array ?? []) include(Number(point[ATTRS]?.x ?? 0), Number(point[ATTRS]?.y ?? 0));
      } else if ((as === "sourcePoint" && !attrs.source) || (as === "targetPoint" && !attrs.target)) {
        include(Number(x), Number(y));
      }
    }
  }
  return left === Infinity ? undefined : { left, top, right, bottom };
}

function addBackground(cells: XmlNode[], background: XmlNode | undefined, gridSize: number): void {
  const bounds = diagramBounds(cells);
  if (!bounds) return;
  // Округляем наружу, чтобы между схемой и фоном оставалась целая крупная клетка.
  const step = gridSize * MAJOR_GRID_STEPS;
  const before = (value: number) => (Math.floor(value / step) - 1) * step;
  const after = (value: number) => (Math.ceil(value / step) + 1) * step;
  // Сохраняем ручные поля, расширяем прямоугольник только при выходе за его границы.
  const old = background && background[ATTRS].id !== BACKGROUND_ID ? geometryOf(background) : undefined;
  const x = old && bounds.left >= old.x ? old.x : before(bounds.left);
  const y = old && bounds.top >= old.y ? old.y : before(bounds.top);
  const right = old && bounds.right <= old.x + old.width ? old.x + old.width : after(bounds.right);
  const bottom = old && bounds.bottom <= old.y + old.height ? old.y + old.height : after(bounds.bottom);
  const geometry = { x: round(x), y: round(y), width: round(right - x), height: round(bottom - y), as: "geometry" };
  const cell = background ?? {
    mxCell: [{ mxGeometry: [], [ATTRS]: geometry }],
    [ATTRS]: { id: BACKGROUND_ID, value: "", style: BACKGROUND_STYLE, vertex: "1", parent: "1" },
  };
  if (background) Object.assign(geometryAttrs(background)!, geometry);
  cells.splice(cells.findIndex((c) => c[ATTRS].id === "1") + 1, 0, cell);
}

/** Подменяет только точку маршрута, добавленную генератором. */
function setAutoWaypoint(edge: XmlNode, point?: { x: string; y: string }): void {
  const previous = edge[ATTRS]["auto-waypoint"];
  if (!point && previous === undefined) return;
  const geometry = child(cellOf(edge), "mxGeometry");
  if (!geometry) return;
  const children: XmlNode[] = geometry.mxGeometry;
  const points = children.find((node) => tagOf(node) === "Array" && node[ATTRS]?.as === "points");
  if (previous !== undefined) {
    const waypoint = points?.Array.length === 1 ? points.Array[0] : undefined;
    if (!waypoint?.mxPoint) return;
    const { x = "0", y = "0" } = waypoint[ATTRS] ?? {};
    if (`${round(Number(x))},${round(Number(y))}` !== previous) return;
  } else if (points?.Array.length) {
    return;
  }

  if (points) children.splice(children.indexOf(points), 1);
  if (!point) {
    delete edge[ATTRS]["auto-waypoint"];
    return;
  }

  children.push({ Array: [{ mxPoint: [], [ATTRS]: point }], [ATTRS]: { as: "points" } });
  edge[ATTRS]["auto-waypoint"] = `${point.x},${point.y}`;
}

function spaceParallelEdges(edges: XmlNode[], byId: (id: string) => XmlNode | undefined): void {
  const pairs = new Map<string, { first: string; second: string; members: Map<string, XmlNode> }>();
  for (const edge of edges) {
    const { source, target } = cellAttrs(edge);
    if (source === target) {
      setAutoWaypoint(edge);
      continue;
    }
    const [first, second] = [source, target].sort();
    const key = `${first}>${second}`;
    const pair = pairs.get(key) ?? { first, second, members: new Map<string, XmlNode>() };
    pair.members.set(edge[ATTRS].id, edge);
    pairs.set(key, pair);
  }

  for (const { first, second, members } of pairs.values()) {
    if (members.size === 1) {
      setAutoWaypoint(members.values().next().value!);
      continue;
    }
    const a = byId(first);
    const b = byId(second);
    if (!a || !b || cellAttrs(a).parent !== cellAttrs(b).parent) continue;

    const g1 = geometryOf(a);
    const g2 = geometryOf(b);
    const x1 = g1.x + g1.width / 2;
    const y1 = g1.y + g1.height / 2;
    const x2 = g2.x + g2.width / 2;
    const y2 = g2.y + g2.height / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.hypot(dx, dy);
    if (!length) continue;

    const parent = cellAttrs(a).parent;
    [...members.keys()].sort().forEach((id, i) => {
      const edge = members.get(id)!;
      // Точки маршрута и центры элементов должны быть в координатах одного родителя.
      if (cellAttrs(edge).parent !== parent) return;
      const offset = (i - (members.size - 1) / 2) * PARALLEL_EDGE_GAP;
      setAutoWaypoint(edge, offset === 0 ? undefined : {
        x: round((x1 + x2) / 2 - (dy / length) * offset),
        y: round((y1 + y2) / 2 + (dx / length) * offset),
      });
    });
  }
}

/** Копия фигуры внутрь якоря: свои id, координаты от угла якоря, подстановка свойств. */
function instantiate(figure: Figure, element: Element, width: number, height: number): XmlNode[] {
  const sx = width / figure.width;
  const sy = height / figure.height;
  const ids = new Set(figure.cells.map((c) => c[ATTRS].id as string));
  const newId = (id: string) => `${element.id}/${id}`;
  const values: Record<string, string> = {
    "%caption%": element.name ?? element.id,
    "%id%": element.id,
    "%type%": element.type ?? "",
  };
  const fill = (text: string) =>
    text.replace(/%caption%|%id%|%type%/g, (placeholder) => values[placeholder]);

  return figure.cells.map((source) => {
    const clone: XmlNode = structuredClone(source);
    const outer = clone[ATTRS];
    const inner = cellAttrs(clone);
    const top = !ids.has(inner.parent);

    outer.id = newId(outer.id);
    inner.parent = top ? element.id : newId(inner.parent);
    if (ids.has(inner.source)) inner.source = newId(inner.source);
    if (ids.has(inner.target)) inner.target = newId(inner.target);
    for (const attrs of [outer, inner]) {
      for (const key of ["value", "label"]) {
        if (typeof attrs[key] === "string") attrs[key] = fill(attrs[key]);
      }
    }

    const dx = top ? figure.x : 0;
    const dy = top ? figure.y : 0;
    const movePoints = (nodes: XmlNode[]) => {
      for (const node of nodes) {
        if (tagOf(node) === "mxPoint") {
          const point = node[ATTRS];
          if (point.x !== undefined) point.x = round((Number(point.x) - dx) * sx);
          if (point.y !== undefined) point.y = round((Number(point.y) - dy) * sy);
        } else if (Array.isArray(node[tagOf(node)])) {
          movePoints(node[tagOf(node)]);
        }
      }
    };
    const geometry = child(cellOf(clone), "mxGeometry");
    if (geometry) {
      const g = geometry[ATTRS] ?? {};
      // У относительной геометрии координаты — доли родителя, масштаб уже учтён.
      if (g.relative !== "1") {
        g.x = round((Number(g.x ?? 0) - dx) * sx);
        g.y = round((Number(g.y ?? 0) - dy) * sy);
        if (g.width !== undefined) g.width = round(Number(g.width) * sx);
        if (g.height !== undefined) g.height = round(Number(g.height) * sy);
      }
      movePoints(geometry.mxGeometry);
    }
    return clone;
  });
}

/**
 * Обновляет диаграмму по блоку модели. Элемент — невидимый контейнер-якорь с
 * копией фигуры своего типа: положение якоря хранится, содержимое пересоздаётся.
 * Модельная ячейка — та, у которой `model-id` равен id: копия в draw.io получает
 * новый id и становится ручной добавкой. Фигура, которой человек сам задал id
 * модели (`archtale="custom"`), остаётся как есть, обновляется только подпись.
 */
export function mergeDrawioSvg(block: Block, existing?: string, options: MergeOptions = {}): MergeResult {
  const relations = identifyRelations(block.relations);
  const relationIds = relations.map((r) => r.id);
  assertUniqueIds(block, relationIds);
  const builtin = readFigure(newFigureSvg(DEFAULT_TYPE));
  const figureFor = (element: Element) =>
    options.figures?.get(element.type ?? DEFAULT_TYPE) ?? options.figures?.get(DEFAULT_TYPE) ?? builtin;

  const tree = existing ? readFile(existing) : emptyFile(block.id);
  const graph = pageGraph(tree);
  const page = (graph[ATTRS] ??= {});
  const size = Number(page.gridSize);
  const gridSize = Number.isFinite(size) && size > 0 ? size : DEFAULT_GRID_SIZE;
  page.grid = "1";
  page.gridSize = String(gridSize);
  // Между штрихами прямоугольника видна страница. Прозрачная страница пропускает фон сайта.
  page.background ??= "light-dark(#ffffff, #121212)";
  const rootNode = child(graph, "root");
  let cells: XmlNode[] = rootNode.root;
  const background = takeBackground(cells);

  const wanted = new Set([...block.elements.map((e) => e.id), ...relationIds]);

  // При переходе между одной и несколькими стрелками переносим ячейку с той же подписью.
  const existingById = new Map(cells.map((cell) => [cell[ATTRS]?.id, cell]));
  const renamed = new Map<string, string>();
  for (const { relation, id, alternateId } of relations) {
    if (alternateId === undefined || wanted.has(alternateId) || existingById.has(id)) continue;
    const cell = existingById.get(alternateId);
    if (!cell || cell[ATTRS]["model-id"] !== alternateId || cellAttrs(cell).edge !== "1") continue;
    const stored = cell[ATTRS].label ?? "";
    const label = relation.label ?? "";
    if (stored !== label && stored !== wrapEdgeLabel(label)) continue;
    cell[ATTRS].id = id;
    cell[ATTRS]["model-id"] = id;
    renamed.set(alternateId, id);
  }
  if (renamed.size) {
    for (const cell of cells) {
      const attrs = cellAttrs(cell);
      for (const ref of ["parent", "source", "target"]) {
        const id = renamed.get(attrs[ref]);
        if (id !== undefined) attrs[ref] = id;
      }
    }
  }

  // Удаление: только модельные ячейки, вместе со всем, что внутри них.
  const removed = cells
    .filter((c) => c[ATTRS]?.["model-id"] === c[ATTRS]?.id && c[ATTRS]?.id && !wanted.has(c[ATTRS].id))
    .map((c) => c[ATTRS].id as string);
  const gone = new Set(removed.flatMap((id) => [...withDescendants(id, cells)]));
  cells = cells.filter((c) => !gone.has(c[ATTRS]?.id));

  // Ручная стрелка переживает удаление фигуры, но отвязывается от неё.
  for (const cell of cells) {
    const attrs = cellAttrs(cell);
    if (gone.has(attrs.source)) delete attrs.source;
    if (gone.has(attrs.target)) delete attrs.target;
  }

  const byId = (id: string) => cells.find((c) => c[ATTRS]?.id === id);
  const update = (cell: XmlNode, id: string, label: string) => {
    asObject(cell);
    cell[ATTRS].label = label;
    cell[ATTRS]["model-id"] = id;
  };

  const needsLayout: string[] = [];
  for (const element of block.elements) {
    const figure = figureFor(element);
    let anchor = byId(element.id);

    if (anchor && (anchor[ATTRS].archtale ?? (anchor[ATTRS]["model-id"] ? "figure" : "custom")) === "custom") {
      update(anchor, element.id, element.name ?? element.id);
      anchor[ATTRS].archtale = "custom";
      continue;
    }

    if (!anchor) {
      const size = { width: figure.width, height: figure.height };
      const { x, y } = placeNew(element, block, cells, size);
      anchor = makeCell(
        element.id,
        { style: ANCHOR_STYLE, vertex: "1", parent: "1" },
        { x: String(x), y: String(y), width: round(size.width), height: round(size.height) },
      );
      cells.push(anchor);
      if (existing) needsLayout.push(element.id);
    }

    // Размер берём из фигуры, пока якорь не растягивали руками. Положение не трогаем.
    const geometry = geometryAttrs(anchor)!;
    const stored = anchor[ATTRS]["figure-size"];
    const resized = stored !== undefined && stored !== `${geometry.width}x${geometry.height}`;
    if (!resized) {
      geometry.width = round(figure.width);
      geometry.height = round(figure.height);
      anchor[ATTRS]["figure-size"] = `${geometry.width}x${geometry.height}`;
    }

    update(anchor, element.id, "");
    anchor[ATTRS].archtale = "figure";
    delete anchor[ATTRS]["tpl-style"];
    cellAttrs(anchor).style = ANCHOR_STYLE;

    const prefix = `${element.id}/`;
    cells = cells.filter((c) => !String(c[ATTRS]?.id ?? "").startsWith(prefix));
    const content = instantiate(figure, element, Number(geometry.width), Number(geometry.height));
    cells.splice(cells.indexOf(anchor) + 1, 0, ...content);
  }

  const edges: XmlNode[] = [];
  for (const { relation, id } of relations) {
    const defaultStyle = options.edgeStyle ?? EDGE_STYLE;
    const templateStyle = relation.type === undefined ? undefined : options.edgeStyles?.get(relation.type);
    let cell = byId(id);
    if (!cell) {
      cell = makeCell(id, { style: defaultStyle, edge: "1", parent: "1" }, { relative: "1" });
      cells.push(cell);
    }
    update(cell, id, wrapEdgeLabel(relation.label ?? ""));
    const attrs = cellAttrs(cell);
    const previousStyle = cell[ATTRS]["tpl-style"];
    if (templateStyle !== undefined) {
      attrs.style = syncLinkStyle(attrs.style ?? "", previousStyle ?? defaultStyle, templateStyle);
      cell[ATTRS]["tpl-style"] = templateStyle;
    } else if (relation.type === undefined && previousStyle !== undefined) {
      attrs.style = syncLinkStyle(attrs.style ?? "", previousStyle, defaultStyle);
      delete cell[ATTRS]["tpl-style"];
    }
    attrs.source = relation.from;
    attrs.target = relation.to;
    edges.push(cell);
  }
  spaceParallelEdges(edges, byId);
  addBackground(cells, background, gridSize);

  rootNode.root = cells;
  return { svg: serialize(tree, existing), needsLayout, removed };
}
