function worksheetPage(range) {
  const template = document.createElement("template");
  template.innerHTML = range.getHtml();
  const source = template.content.querySelector("table");
  if (!source) throw new Error("Worksheet did not supply a printable range");
  const page = document.createElement("section");
  const table = page.appendChild(document.createElement("table"));
  // Rebuild the SDK's clipboard table using only cell content and print styles.
  for (const row of source.rows) {
    const targetRow = table.insertRow();
    targetRow.style.height = row.style.height;
    for (const cell of row.cells) {
      const target = targetRow.insertCell();
      target.textContent = cell.textContent;
      target.colSpan = cell.colSpan;
      target.rowSpan = cell.rowSpan;
      for (const key of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "textDecoration",
        "color", "backgroundColor", "verticalAlign", "textAlign", "borderTop", "borderLeft", "borderRight", "borderBottom"]) {
        target.style[key] = cell.style[key];
      }
    }
  }
  return page;
}

function collectSlideImages(images, wanted) {
  // The editor renders standalone SVG slide images. Match their slide IDs,
  // since thumbnail order and the number of mounted DOM nodes can change.
  for (const img of document.querySelectorAll("#canvas img")) {
    const src = img.currentSrc || img.src;
    if (!src.startsWith("data:image/svg+xml;charset=utf-8,")) continue;
    const xml = decodeURIComponent(src.slice(src.indexOf(",") + 1));
    const svg = new DOMParser().parseFromString(xml, "image/svg+xml").documentElement;
    const id = svg.getAttribute("data-mop-svg-slide");
    if (svg.localName === "svg" && wanted.has(id)) images.set(id, src);
  }
}

async function presentationPages(api, root) {
  const { PowerPoint } = api.getJsApi();
  await PowerPoint.run(async context => {
    const presentation = context.presentation;
    const slides = presentation.slides;
    const selected = presentation.getSelectedSlides();
    slides.load("items/id");
    selected.load("items/id");
    await context.sync();
    const ids = slides.items.map(slide => slide.id);
    const selection = selected.items.map(slide => slide.id);
    const wanted = new Set(ids);
    const images = new Map();
    collectSlideImages(images, wanted);
    let changed = false;
    try {
      for (const id of ids) {
        if (!images.has(id)) {
          changed = true;
          presentation.setSelectedSlides([id]);
          await context.sync();
          const deadline = performance.now() + 5000;
          while (!images.has(id) && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
            collectSlideImages(images, wanted);
          }
        }
        if (!images.has(id)) throw new Error(`Missing printable artwork for slide ${id}`);
        const page = root.appendChild(document.createElement("section"));
        page.className = "print-slide";
        page.appendChild(new Image()).src = images.get(id);
      }
    } finally {
      if (changed && selection.length) {
        presentation.setSelectedSlides(selection);
        await context.sync();
      }
    }
  });
}

export async function preparePrintPages(editor) {
  const root = document.createElement("main");
  root.className = "print-pages";
  if (editor.suite === "sheet") {
    for (const sheet of editor.api.sheet.workbook.getWorksheets()) {
      const range = sheet.visible && sheet.getUsedRange();
      if (range) root.append(worksheetPage(range));
    }
  } else {
    await presentationPages(editor.api.presentation, root);
  }
  return root;
}
