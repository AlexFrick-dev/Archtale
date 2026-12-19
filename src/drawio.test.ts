import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { mergeDrawioSvg, newFigureSvg, newLinkSvg, readFigure, readLinkStyle, restoreDiagram } from "./drawio.js";
import { parseMarkdown } from "./parse.js";

const block = (body: string) =>
  parseMarkdown("```model b\n" + body + "\n```\n", "file")[0];

const decode = (svg: string) =>
  /\scontent="([^"]*)"/
    .exec(svg)![1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const escape = (xml: string) =>
  xml.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const file = (cells: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" content="${escape(
    `<mxfile><diagram id="b" name="b"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`,
  )}"><rect/></svg>`;

const anchor = (id: string, x: number) =>
  `<object label="" id="${id}" model-id="${id}" archtale="figure"><mxCell style="group;" vertex="1" parent="1"><mxGeometry x="${x}" y="7" width="140" height="60" as="geometry"/></mxCell></object>`;

/** Составная фигура: круг со смещением 10,20 и подпись. */
const composite = readFigure(
  file(
    `<mxCell id="round" value="" style="ellipse;" vertex="1" parent="1"><mxGeometry x="10" y="20" width="100" height="100" as="geometry"/></mxCell>` +
      `<mxCell id="text" value="%caption% / %type% / %id%" style="text;" vertex="1" parent="1"><mxGeometry x="10" y="120" width="100" height="20" as="geometry"/></mxCell>`,
  ),
);

test("новая диаграмма: якорь с id модели, фигура внутри, связь", () => {
  const result = mergeDrawioSvg(block('a "А" -> b "Б": связь & <подпись>'));
  const xml = decode(result.svg);
  assert.match(xml, /id="a" model-id="a"/);
  assert.match(xml, /<mxCell style="group;"/);
  assert.match(xml, /id="a\/shape" value="А"[^>]*parent="a"/);
  assert.match(xml, /id="a&gt;b"/);
  assert.match(xml, /source="a"/);
  assert.match(xml, /label="связь &amp; &lt;подпись&gt;"/);
  assert.deepEqual(result.needsLayout, []);
});

test("фигура типа: свойства подставлены, координаты от угла, размер как у рисунка", () => {
  const figures = new Map([["person", composite]]);
  const xml = decode(mergeDrawioSvg(block('a "Имя" [person] -> b'), undefined, { figures }).svg);
  assert.match(xml, /id="a\/round"[^>]*><mxGeometry x="0" y="0" width="100" height="100"/);
  assert.match(xml, /value="Имя \/ person \/ a"/);
  assert.match(xml, /id="a\/text"[^>]*parent="a"[^>]*><mxGeometry x="0" y="100"/);
  assert.match(xml, /figure-size="100x120"/);
  // b без типа и без default в наборе — встроенная фигура.
  assert.match(xml, /id="b\/shape" value="b"/);
});

test("элемент без типа берёт default из набора", () => {
  const figures = new Map([["default", composite]]);
  const xml = decode(mergeDrawioSvg(block("a -> b"), undefined, { figures }).svg);
  assert.match(xml, /id="a\/round"/);
});

test("существующий якорь: положение остаётся, подпись из модели, файл сохраняет картинку", () => {
  const { svg } = mergeDrawioSvg(block('a "Новое" -> b'), file(anchor("a", 500) + anchor("b", 900)));
  const xml = decode(svg);
  assert.match(xml, /value="Новое"/);
  assert.match(xml, /x="500" y="7"/);
  assert.match(svg, /<rect\/>/);
});

test("смена фигуры типа доходит до схемы: содержимое пересоздаётся, положение остаётся", () => {
  const first = mergeDrawioSvg(block("a -> b")).svg;
  const moved = first.replace(/(id=&quot;a&quot;[\s\S]*?x=&quot;)0/, "$1500");
  assert.notEqual(moved, first);
  const figures = new Map([["default", composite]]);
  const xml = decode(mergeDrawioSvg(block("a -> b"), moved, { figures }).svg);
  assert.doesNotMatch(xml, /a\/shape/);
  assert.match(xml, /id="a\/round"/);
  assert.match(xml, /x="500"/);
  assert.match(xml, /<mxGeometry x="500" y="0" width="100" height="120"/);
});

test("растянутый руками якорь сохраняет размер, фигура масштабируется", () => {
  const first = mergeDrawioSvg(block("a -> b"), undefined, { figures: new Map([["default", composite]]) }).svg;
  const stretched = first.replace(/width=&quot;100&quot; height=&quot;120&quot;/, "width=&quot;200&quot; height=&quot;240&quot;");
  assert.notEqual(stretched, first);
  const xml = decode(mergeDrawioSvg(block("a -> b"), stretched, { figures: new Map([["default", composite]]) }).svg);
  assert.match(xml, /width="200" height="240"/);
  assert.match(xml, /id="a\/round"[^>]*><mxGeometry x="0" y="0" width="200" height="200"/);
});

test("ручная добавка в контейнере с чужим id остаётся при пересоздании", () => {
  const manual = `<mxCell id="note" value="заметка" vertex="1" parent="a"><mxGeometry as="geometry"/></mxCell>`;
  const xml = decode(mergeDrawioSvg(block("a -> b"), file(anchor("a", 0) + manual + anchor("b", 300))).svg);
  assert.match(xml, /value="заметка"/);
  assert.match(xml, /id="a\/shape"/);
});

test("новый элемент встаёт рядом с соседом и попадает в отчёт", () => {
  const result = mergeDrawioSvg(block("a -> c"), file(anchor("a", 500)));
  assert.deepEqual(result.needsLayout, ["c"]);
  assert.match(decode(result.svg), /x="760" y="7"/);
});

test("удалённый из модели элемент уходит со связями и содержимым", () => {
  const edge = `<object label="" id="a&gt;b" model-id="a&gt;b"><mxCell edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell></object>`;
  const inside = `<mxCell id="b/shape" vertex="1" parent="b"><mxGeometry as="geometry"/></mxCell>`;
  const result = mergeDrawioSvg(block("a -> z"), file(anchor("a", 0) + anchor("b", 300) + edge + inside));
  const xml = decode(result.svg);
  assert.deepEqual(result.removed.sort(), ["a>b", "b"]);
  assert.doesNotMatch(xml, /model-id="b"/);
  assert.doesNotMatch(xml, /b\/shape/);
});

test("ручные ячейки и копии не трогаются, ручная стрелка отвязывается", () => {
  const manual = `<mxCell id="manual" value="заметка" vertex="1" parent="1"><mxGeometry as="geometry"/></mxCell>`;
  const copy = `<object label="копия" id="rnd" model-id="a"><mxCell vertex="1" parent="1"><mxGeometry as="geometry"/></mxCell></object>`;
  const arrow = `<mxCell id="arrow" edge="1" parent="1" source="manual" target="b"><mxGeometry relative="1" as="geometry"/></mxCell>`;
  const xml = decode(
    mergeDrawioSvg(block("a -> c"), file(anchor("a", 0) + anchor("b", 300) + manual + copy + arrow)).svg,
  );
  assert.match(xml, /value="заметка"/);
  assert.match(xml, /label="копия"/);
  assert.match(xml, /id="arrow"/);
  assert.match(xml, /source="manual"/);
  assert.doesNotMatch(xml, /target="b"/);
});

test("фигура с id из Edit Data остаётся как есть и со второго запуска", () => {
  const drawn = `<mxCell id="a" value="старое" style="ellipse;" vertex="1" parent="1"><mxGeometry x="42" width="10" height="10" as="geometry"/></mxCell>`;
  const first = mergeDrawioSvg(block('a "Имя" -> b'), file(drawn)).svg;
  const xml = decode(mergeDrawioSvg(block('a "Имя" -> b'), first).svg);
  assert.match(xml, /label="Имя" id="a" model-id="a" archtale="custom"/);
  assert.match(xml, /style="ellipse;"/);
  assert.match(xml, /x="42"/);
  assert.doesNotMatch(xml, /a\/shape/);
});

test("ячейка старого формата переводится на якорь с сохранением положения", () => {
  const old = `<object label="Сайт" id="a" model-id="a" tpl-style="x;"><mxCell style="rounded=1;" vertex="1" parent="1"><mxGeometry x="260" width="140" height="60" as="geometry"/></mxCell></object>`;
  const xml = decode(mergeDrawioSvg(block('a "Сайт" -> b'), file(old)).svg);
  assert.match(xml, /<mxCell style="group;"/);
  assert.doesNotMatch(xml, /tpl-style/);
  assert.match(xml, /x="260"/);
  assert.match(xml, /id="a\/shape" value="Сайт"/);
});

test("сжатая страница читается, результат несжатый", () => {
  const model = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${anchor("a", 500)}</root></mxGraphModel>`;
  const packed = deflateRawSync(encodeURIComponent(model)).toString("base64");
  const svg = `<svg content="${escape(`<mxfile><diagram id="b" name="b">${packed}</diagram></mxfile>`)}"></svg>`;
  const xml = decode(mergeDrawioSvg(block('a "Имя" -> b'), svg).svg);
  assert.match(xml, /x="500"/);
  assert.match(xml, /value="Имя"/);
});

test("файл нового типа: одна фигура с %caption%", () => {
  const figure = readFigure(newFigureSvg("person"));
  assert.equal(figure.cells.length, 1);
  assert.deepEqual([figure.width, figure.height], [140, 60]);
  assert.match(decode(newFigureSvg("person")), /value="%caption%"/);
});

test("пустой файл типа — ошибка", () => {
  assert.throws(() => readFigure(file("")), /нет ни одной фигуры/);
});

test("стиль стрелок получают только новые связи", () => {
  const first = mergeDrawioSvg(block("a -> b")).svg;
  const xml = decode(mergeDrawioSvg(block("a -> b\nb -> c"), first, { edgeStyle: "dashed=1;" }).svg);
  assert.match(xml, /id="a&gt;b"[^>]*><mxCell style="rounded=0;html=1;endArrow=block;"/);
  assert.match(xml, /id="b&gt;c"[^>]*><mxCell style="dashed=1;"/);
});

test("файл стиля стрелок: шаблон читается, стрелок должно быть ровно одна", () => {
  assert.equal(readLinkStyle(newLinkSvg()), "rounded=0;html=1;endArrow=block;");
  const arrow = (id: string) => `<mxCell id="${id}" style="dashed=1;" edge="1" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>`;
  assert.equal(readLinkStyle(file(arrow("x"))), "dashed=1;");
  assert.throws(() => readLinkStyle(file("")), /ровно одна стрелка, найдено: 0/);
  assert.throws(() => readLinkStyle(file(arrow("x") + arrow("y"))), /найдено: 2/);
});

test("стиль подписи приходит со стилем стрелки, текст образца — нет", () => {
  assert.match(decode(newLinkSvg()), /value="подпись"/);
  const edgeStyle = readLinkStyle(
    file(`<mxCell id="x" value="образец" style="fontColor=#ff0000;fontSize=16;" edge="1" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>`),
  );
  const xml = decode(mergeDrawioSvg(block("a -> b: своя"), undefined, { edgeStyle }).svg);
  assert.match(xml, /label="своя"[^>]*><mxCell style="fontColor=#ff0000;fontSize=16;"/);
  assert.doesNotMatch(xml, /образец/);
});

test("фон лежит под фигурами и меняет размер, не сдвигая новые элементы", () => {
  const first = mergeDrawioSvg(block("a -> b")).svg;
  const xml = decode(first);
  assert.match(xml, /<mxGraphModel [^>]*grid="1" gridSize="10"/);
  assert.match(xml, /background="light-dark\(#ffffff, #121212\)"/);
  assert.match(xml, /<mxCell id="1" parent="0"\/><mxCell id="archtale:background"/);
  assert.match(xml, /fillStyle=dashed;fillColor=light-dark\(#E5E5E5,#969696\);gradientColor=none;strokeColor=#E5E5E5;/);
  assert.match(xml, /<mxGeometry x="-40" y="-40" width="480" height="160"/);
  const expanded = mergeDrawioSvg(block("a -> b\nb -> c"), first);
  assert.deepEqual(expanded.needsLayout, ["c"]);
  assert.match(decode(expanded.svg), /<mxGeometry x="520" y="0"/);
  assert.match(decode(expanded.svg), /<mxGeometry x="-40" y="-40" width="760" height="160"/);
  const reduced = mergeDrawioSvg(block("a -> b"), expanded.svg);
  assert.equal(reduced.svg, first);
});

test("генерация включает сетку и пересчитывает поля фона по заданному шагу", () => {
  const model = block("a -> b");
  const existing = mergeDrawioSvg(model).svg
    .replace('grid=&quot;1&quot;', 'grid=&quot;0&quot;')
    .replace('gridSize=&quot;10&quot;', 'gridSize=&quot;15&quot;');
  const { svg } = mergeDrawioSvg(model, existing);
  const xml = decode(svg);
  assert.match(xml, /<mxGraphModel [^>]*grid="1" gridSize="15"/);
  assert.match(xml, /<mxGeometry x="-60" y="-60" width="540" height="180"/);
  assert.equal(mergeDrawioSvg(model, svg).svg, svg);
});

test("фон привязывается к крупной сетке снаружи, фигуры между линиями остаются на месте", () => {
  const model = block("a -> b");
  const existing = file(anchor("a", -161.5) + anchor("b", 101));
  const { svg } = mergeDrawioSvg(model, existing);
  const xml = decode(svg);
  assert.match(xml, /<mxGeometry x="-240" y="-40" width="560" height="160"/);
  assert.match(xml, /<mxGeometry x="-161.5" y="7"/);
  assert.match(xml, /<mxGeometry x="101" y="7"/);
  assert.equal(mergeDrawioSvg(model, svg).svg, svg);
});

test("после экспорта сохраняются сетка модели и новая картинка draw.io", () => {
  const existing = file("").replace("&lt;mxGraphModel&gt;", escape('<mxGraphModel gridSize="15">'));
  const source = mergeDrawioSvg(block("a -> b"), existing).svg;
  const rendered = source
    .replace(escape('grid="1"'), escape('grid="0"'))
    .replace(escape('gridSize="15"'), escape('gridSize="10"'))
    .replace("<rect/>", "<path/>");
  assert.match(decode(rendered), /grid="0"/);
  const result = restoreDiagram(rendered, source);
  assert.equal(result, source.replace("<rect/>", "<path/>"));
});

test("ручной фон с той же штриховкой сохраняет поля и не дублируется", () => {
  const manual = `<mxCell id="manual" parent="1" style="rounded=0;whiteSpace=wrap;html=1;fillStyle=dashed;fillColor=light-dark(#E5E5E5,#969696);gradientColor=none;strokeColor=#E5E5E5;" value="" vertex="1"><mxGeometry height="100" width="600" x="-30" y="-10" as="geometry"/></mxCell>`;
  const existing = file(manual + anchor("a", 0) + anchor("b", 260));
  const first = mergeDrawioSvg(block("a -> b"), existing).svg;
  assert.ok(decode(first).includes(manual));
  const xml = decode(mergeDrawioSvg(block("a -> b\nb -> c"), first).svg);
  assert.doesNotMatch(xml, /archtale:background/);
  assert.match(xml, /height="100" width="750" x="-30" y="-10"/);
  assert.match(xml, /<mxGeometry x="520" y="7"/);
});

test("фон учитывает изгиб стрелки за границами фигур", () => {
  const edge = `<mxCell id="arrow" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"><Array as="points"><mxPoint x="0" y="-100"/></Array></mxGeometry></mxCell>`;
  const existing = file(anchor("a", -200) + anchor("b", 100) + edge);
  const xml = decode(mergeDrawioSvg(block("a -> b"), existing).svg);
  assert.match(xml, /<mxGeometry x="-240" y="-160" width="520" height="280"/);
});

test("заданный вручную цвет страницы сохраняется", () => {
  const manual = `<svg content="${escape(
    `<mxfile><diagram id="b" name="b"><mxGraphModel background="#ffeeaa"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`,
  )}"></svg>`;
  assert.match(decode(mergeDrawioSvg(block("a -> b"), manual).svg), /background="#ffeeaa"/);
});

test("перенос по словам ограничивает подпись связи 25 символами и не меняет модель и фигуры", () => {
  const label = "подписывается на значения по opc.tcp";
  const model = block(`a "${label}" -> b: ${label}`);
  const { svg } = mergeDrawioSvg(model);
  const xml = decode(svg);
  assert.match(xml, /label="подписывается на значения&#xa;по opc.tcp"/);
  assert.ok(xml.includes(`value="${label}"`));
  assert.equal(model.relations[0].label, label);
  assert.equal(mergeDrawioSvg(model, svg).svg, svg);
});

test("ровно 25 символов остаются на одной строке, более длинное слово делится без дефиса", () => {
  const word = "1234567890123456789012345";
  const xml = decode(mergeDrawioSvg(block(`a -> b: ${word}\nb -> c: ${word}${word}x & y`)).svg);
  assert.ok(xml.includes(`label="${word}"`));
  assert.ok(xml.includes(`label="${word}&#xa;${word}&#xa;x &amp; y"`));
});

test("при смене числа стрелок сохраняется стиль связи с длинной подписью до и после переноса", () => {
  const line = "a -> b: настраивает сигналы и серверы по HTTP";
  const first = mergeDrawioSvg(block(line), undefined, { edgeStyle: "dashed=1;" }).svg;
  for (const existing of [first, first.replace("&amp;#xa;", " ")]) {
    const parallel = mergeDrawioSvg(block(line + "\na -> b: другая связь"), existing);
    assert.deepEqual(parallel.removed, []);
    const single = mergeDrawioSvg(block(line), parallel.svg);
    assert.match(decode(single.svg), /id="a&gt;b"[^>]*><mxCell style="dashed=1;"/);
  }
});

test("параллельные связи различаются по подписи, сохраняется стиль существующей стрелки", () => {
  const first = mergeDrawioSvg(block("a -> b: раз"), undefined, { edgeStyle: "dashed=1;" }).svg;
  const model = block("a -> b: два\na -> b: раз\na -> b: раз");
  const merged = mergeDrawioSvg(model, first).svg;
  const xml = decode(merged);
  assert.match(xml, /label="раз" id="a&gt;b#[0-9a-f]{16}"[^>]*><mxCell style="dashed=1;"/);
  assert.match(xml, /label="два" id="a&gt;b#[0-9a-f]{16}"/);
  assert.equal((xml.match(/edge="1"/g) ?? []).length, 2);
  assert.deepEqual(mergeDrawioSvg(block("a -> b: раз\na -> b: два"), merged).removed, []);
  assert.match(decode(mergeDrawioSvg(block("a -> b: раз"), merged).svg), /id="a&gt;b"[^>]*><mxCell style="dashed=1;"/);
});
