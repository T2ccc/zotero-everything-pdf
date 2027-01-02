const PREFS = "extensions.zotero.everythingPDF.";
const HTML = "http://www.w3.org/1999/xhtml";
const MENUS = {
	"everything-pdf-find": ["Find PDF with Everything", findSelected],
	"everything-pdf-check": ["Check Attached PDF", checkAttached]
};

let icon;
let stopped = false;

const esPath = () => PathUtils.join(Zotero.DataDirectory.dir, "everything-pdf-es.exe");
const plain = s => s.replace(/<\/?[a-z][a-z:]*( [^<>]*=[^<>]*)?>/gi, "");
const count = (n, noun) => `${n} ${noun}${n == 1 ? "" : "s"}`;
const fileSize = n => n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : `${(n / 1e6).toFixed(1)} MB`;
const squash = s => plain(s).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

async function log(action, item, ...details) {
	if (item && !Zotero.Prefs.get(PREFS + "log", true)) return;
	let time = new Date().toLocaleString("sv");
	let line = item ? [time, action, `"${plain(item.getField("title"))}"`, ...details].join("  ") + "\r\n" : "";
	await IOUtils.writeUTF8(PathUtils.join(Zotero.DataDirectory.dir, "everything-pdf.log"), line, { mode: "appendOrCreate" })
		.catch(Zotero.logError);
}

async function installES(rootURI) {
	let exe = await (await fetch(rootURI + "es.exe")).arrayBuffer();
	await IOUtils.write(esPath(), new Uint8Array(exe));
}

async function listPDFs() {
	let maxSize = Math.max(0, parseInt(Zotero.Prefs.get(PREFS + "maxSize", true))) || 80;
	let skipped = Zotero.Prefs.get(PREFS + "skipFolders", true).split("\n")
		.map(folder => folder.trim().replace(/^"|"$/g, "").replace(/(?!^)[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase() + "\\")
		.filter(folder => folder != "\\");
	let { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
	let proc = await Subprocess.call({
		command: esPath(),
		arguments: ["-timeout", "5000", "-cp", "65001", "-csv", "-no-header", "-size", "-size-format", "1",
			"-full-path-and-name", "ext:pdf", "!attrib:O", `size:<${maxSize}mb`],
		stderr: "stdout"
	});
	let out = "";
	for (let chunk; chunk = await proc.stdout.readString();) out += chunk;
	let { exitCode } = await proc.wait();
	if (exitCode) throw new Error(`Can't reach Everything. Make sure it is running.\n\n${out.trim()} (${exitCode})`);
	return [...out.matchAll(/^(\d+),"(.*)"\r?$/gm)].map(m => [m[1], m[2]])
		.filter(([, path]) => !path.includes("$RECYCLE.BIN") && !skipped.some(folder => path.toLowerCase().startsWith(folder)));
}

async function readPDFs(list, prune) {
	let cacheFile = PathUtils.join(Zotero.DataDirectory.dir, "everything-pdf.json");
	let cache = await IOUtils.readJSON(cacheFile, { decompress: true }).catch(() => null) ?? {};
	let files = {};
	for (let [size, path] of list) {
		(files[size + "|" + PathUtils.filename(path)] ??= { size, paths: [] }).paths.push(path);
	}

	let stale = prune ? Object.keys(cache).filter(key => !(key in files)) : [];
	for (let key of stale) delete cache[key];

	let todo = Object.keys(files).filter(key => !(key in cache));
	let total = todo.length;
	let work = async () => {
		let worker;
		for (let key; !stopped && (key = todo.pop());) {
			let buf;
			try {
				buf = new Uint8Array(await IOUtils.read(files[key].paths[0])).buffer;
			}
			catch (e) {
				continue;
			}
			if (!worker) {
				worker = new Zotero.PDFWorker.constructor();
				worker._init();
			}
			try {
				let { text, totalPages } = await Promise.race([
					worker._query("pdf.getFulltext", { buf, maxPages: 2 }, [buf]),
					Zotero.Promise.delay(30000).then(() => { throw new Error("Timed out"); })
				]);
				cache[key] = [squash(text).slice(0, 6000), totalPages];
			}
			catch (e) {
				cache[key] = [""];
				worker._worker.terminate();
				worker = null;
			}
			if (!stopped) Zotero.updateZoteroPaneProgressMeter((total - todo.length) / total * 100);
		}
		worker?._worker.terminate();
	};
	await Promise.all(Array.from({ length: Math.min(8, total) }, work));
	if ((total || stale.length) && !stopped) await IOUtils.writeJSON(cacheFile, cache, { compress: true }).catch(Zotero.logError);
	return Object.entries(files).sort(([, a], [, b]) => b.size - a.size).map(([key, file]) => {
		let [text, pages] = cache[key] ?? [""];
		return { text, pages, ...file };
	});
}

let queue = Promise.resolve();
const read = (getList, prune) => queue = queue.catch(() => {}).then(async () => readPDFs(await getList(), prune));

function selfTitle(item) {
	let key = squash(item.getField("title"));
	let { lastName = "", firstName = "" } = item.getCreators()[0] ?? {};
	let author = squash(/[\u4e00-\u9fff]/.test(lastName) ? lastName + firstName : lastName);
	return key && author ? new RegExp(`${key}.{0,150}?${author}(?!etal|(19|20)\\d\\d)`) : null;
}

function isSupplement(self, { text, paths }) {
	return /correctionto|erratum|corrigendum|commenton|supportinginformationfor|supplementary|supplementalmaterial|peerreviewfile|补充材料/.test(text.slice(0, text.search(self)))
		|| paths.some(p => /MOESM|[-_ ]sup[-_ ]|supporting[-_ ]?info|supplement|补充材料/i.test(PathUtils.filename(p)));
}

function isDistinctive(title) {
	return squash(title).replace(/[\u3040-\u30ff\u4e00-\u9fff]/g, "$&$&$&").length >= 40;
}

const sortByGroup = (rows, order) => rows.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
const isTemporary = path => /\\AppData\\|cachedata/i.test(path);

async function pdfAttachments(item) {
	let found = [];
	for (let att of await Zotero.Items.getAsync(item.getAttachments())) {
		if (att.isPDFAttachment() && await att.fileExists()) found.push(att);
	}
	return found;
}

async function retire({ item, old, real }) {
	let path = old.getFilePath();
	if (real?.libraryID == old.libraryID && !(await pdfAttachments(real)).length) {
		old.parentID = real.id;
		await old.saveTx();
		return log("Moved", item, path, `to "${plain(real.getField("title"))}"`);
	}
	await Zotero.Items.trashTx([old.id]);
	await log("Trashed", item, path);
}

async function findSelected(win, items) {
	let attached = await inspect(items);
	let targets = [
		...items.filter(item => !attached.some(row => row.item == item)).map(item => ({ item })),
		...attached.filter(row => row.group != "Looks right").map(({ item, old, real }) => ({ item, old, real, keep: !real }))
	];
	let skipped = items.length - targets.length;
	if (targets.length) return findPDFs(win, targets, skipped && `Skipped ${count(skipped, "item")} that already ${skipped > 1 ? "have" : "has"} the right PDF.`);
	return findPDFs(win, attached.map(({ item, old }) => ({ item, old, keep: true })), `The attached ${attached.length > 1 ? "PDFs look" : "PDF looks"} right.`, true);
}

async function findPDFs(win, targets, note, extra) {
	let library = Zotero.DataDirectory.dir + "\\";
	let index = await read(listPDFs, true);
	for (let file of index) file.names = file.paths.map(p => squash(PathUtils.filename(p)));
	let outside = index.map(file => ({ ...file, paths: file.paths.filter(p => !p.startsWith(library)) }))
		.filter(file => file.paths.length);
	if (!index.length) return "Everything found no PDFs on this computer.";
	let rows = [];
	for (let { item, old, real, keep } of targets) {
		await Zotero.Promise.delay();
		let current = old && index.find(file => file.paths.includes(old.getFilePath()));
		let others = current ? index.filter(file => file.size != current.size || file.pages != current.pages) : old ? index : outside;
		let self = selfTitle(item), key = squash(item.getField("title")).slice(0, 40);
		let hits = self ? others.filter(({ text }) => text.includes(key) && self.test(text)) : [];
		let papers = hits.filter(file => !isSupplement(self, file));
		let attached = !old && (await Zotero.Items.getAsync(item.getAttachments())).some(att => att.isPDFAttachment());
		let verified = papers.length > 0 && isDistinctive(item.getField("title")) && !attached;
		if (papers.length) hits = papers;
		else if (!hits.length && key) hits = others.filter(({ names }) => names.some(name => name.includes(key)));
		if (!hits.length) {
			rows.push({ item, old, real, keep, attached, group: extra ? "No other copy" : "Not found" });
			continue;
		}
		let matches = [];
		for (let { size, pages, paths } of hits) {
			if (matches.some(v => v.size == size && v.pages == pages)) continue;
			matches.push({ size, pages, path: paths.find(p => !isTemporary(p)) ?? paths[0] });
		}
		matches.sort((a, b) => isTemporary(a.path) - isTemporary(b.path));
		rows.push({ item, old, real, keep, attached, matches, checked: verified && !keep, group: verified ? "Verified" : "Needs review" });
	}
	sortByGroup(rows, ["Needs review", "Verified", "Not found", "No other copy"]);
	let found = rows.filter(row => row.matches).length;

	let title = !extra ? `${found} of ${count(rows.length, "PDF")} found`
		: found ? `Other copies of ${count(found, "paper")}` : "No other copies found";
	let label = picked => `${(picked.length ? picked : rows).every(row => row.old) ? "Replace" : "Import"} ${count(picked.length, "PDF")}`;
	if (rows.some(row => row.old && (row.matches || !row.keep))) {
		note = [note, "Replaced PDFs go to the paper they belong to, or to Zotero's trash."].filter(Boolean).join(" ");
	}
	if (!await dialog(win, title, rows, { note, local: true, label: found && label })) return;
	let picked = rows.filter(row => row.checked);
	showProgress(win, "Importing PDFs…");
	let failed = [];
	for (let [i, row] of picked.entries()) {
		let { item, path } = row;
		Zotero.updateZoteroPaneProgressMeter(i / picked.length * 100);
		try {
			let added = await Zotero.Attachments.importFromFile({
				file: path,
				parentItemID: item.id,
				fileBaseName: Zotero.Attachments.getFileBaseNameFromItem(item)
			});
			await log("Imported", item, path, "as " + added.getFilePath());
			if (row.old) await retire(row);
		}
		catch (e) {
			Zotero.logError(e);
			failed.push(path);
			await log("Failed", item, path, e.message);
		}
	}
	return failed.length && "Couldn't finish:\n" + failed.join("\n");
}

async function inspect(items) {
	let entries = [];
	for (let item of items) {
		let attachments = await pdfAttachments(item);
		if (attachments.length) entries.push({ item, attachments, self: selfTitle(item) });
	}
	let index = await read(async () => Promise.all(
		entries.flatMap(e => e.attachments).map(async att => [(await IOUtils.stat(att.getFilePath())).size, att.getFilePath()])));
	let papers = [];
	for (let id of new Set(items.map(item => item.libraryID))) {
		let all = (await Zotero.Items.getAll(id, true)).filter(item => item.isRegularItem());
		await Zotero.Items.loadDataTypes(all);
		for (let item of all) {
			let title = item.getField("title"), self = isDistinctive(title) && selfTitle(item);
			if (self) papers.push({ item, self, key: squash(title) });
		}
	}
	let rows = [];
	for (let { item, self, attachments } of entries) {
		let files = attachments.map(old => ({ old, ...index.find(f => f.paths.includes(old.getFilePath())) }));
		let right = self && files.find(f => self.test(f.text) && !isSupplement(self, f));
		let file = right || files[0], real;
		if (!right) {
			let key = squash(item.getField("title"));
			for (let f of files.filter(f => !self?.test(f.text))) {
				real = papers.find(p => p.key != key && p.self.test(f.text) && !isSupplement(p.self, f))?.item;
				if (real) {
					file = f;
					break;
				}
			}
		}
		rows.push({
			item, real,
			old: file.old,
			matches: [{ path: file.old.getFilePath(), pages: file.pages }],
			detail: real && "Actually: " + plain(real.getField("title")),
			checked: right ? undefined : !!real,
			group: real ? "Wrong PDF" : right ? "Looks right" : "Not recognized"
		});
	}
	return sortByGroup(rows, ["Wrong PDF", "Not recognized", "Looks right"]);
}

async function checkAttached(win, items) {
	let rows = await inspect(items);
	if (!rows.length) return "None of the selected items has a PDF to check.";
	let doubtful = rows.filter(row => row.group != "Looks right").length;
	let skipped = items.length - rows.length;
	let title = doubtful ? `${doubtful} of ${count(rows.length, "PDF")} to review` : "No problems found";
	let note = skipped ? `Skipped ${count(skipped, "item")} without a PDF` : "";
	let label = picked => `Find the right ${picked.length > 1 ? "PDFs" : "PDF"}`;
	if (!await dialog(win, title, rows, { note, label: doubtful && label })) return;
	showProgress(win, "Reading PDFs…");
	return findPDFs(win, rows.filter(row => row.checked));
}

async function openRenderer(box, el) {
	let base = "resource://zotero/reader/pdf/";
	let frame = el("iframe", { src: "resource://zotero/reader/read-aloud-first-run.html", hidden: true });
	box.append(frame);
	while (frame.contentWindow?.location.href == "about:blank") await Zotero.Promise.delay(20);
	if (!frame.contentWindow) return () => null;
	let render = frame.contentWindow.eval(`var task; async (data, number, width) => {
		let pdfjs = await import("${base}build/pdf.mjs");
		pdfjs.GlobalWorkerOptions.workerSrc = "${base}build/pdf.worker.mjs";
		if (data) {
			task?.destroy();
			task = pdfjs.getDocument({ data, cMapUrl: "${base}web/cmaps/", standardFontDataUrl: "${base}web/standard_fonts/", wasmUrl: "${base}web/wasm/" });
		}
		let page = await (await task.promise).getPage(number);
		let viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
		let canvas = Object.assign(document.createElement("canvas"), { width: viewport.width, height: viewport.height });
		await page.render({ canvas, viewport, intent: "print" }).promise;
		return canvas.toDataURL("image/jpeg", 0.85);
	}`);
	let opened;
	return async (path, number, width) => {
		let data = path == opened ? null : await IOUtils.read(path);
		if (!frame.contentWindow) return null;
		opened = path;
		return render(Cu.cloneInto(data, frame.contentWindow), number, width);
	};
}

function openViewer({ win, box, el, drawPage }, match, number) {
	let total = match.pages || 1, turned = 0, focused = win.document.activeElement;
	let behind = box.querySelectorAll("main, footer");
	let image = el("img");
	let position = el("span");
	let turn = async (step) => {
		let current = number = Math.max(1, Math.min(total, number + step));
		position.textContent = `${number} of ${total}`;
		previous.disabled = number == 1;
		next.disabled = number == total;
		viewer.focus({ focusVisible: false });
		for (let width of [800, 1600]) {
			let src = await drawPage(match, current, () => viewer.isConnected && number == current, width);
			if (src && number == current) image.src = src;
		}
	};
	let close = () => {
		viewer.remove();
		behind.forEach(node => node.inert = false);
		focused?.focus({ focusVisible: false });
	};
	let previous = el("button", { className: "arrow", textContent: "‹", title: "Previous page", onclick: () => turn(-1) });
	let next = el("button", { className: "arrow", textContent: "›", title: "Next page", onclick: () => turn(1) });
	let open = el("button", { textContent: "Open PDF", onclick: () => Zotero.launchFile(match.path) });
	let viewer = el("div", { className: "viewer", tabIndex: -1 }, previous, el("figure", {}, image, el("figcaption", {}, position, open)), next);
	viewer.onclick = ({ target }) => { if (target == viewer) close(); };
	viewer.onkeydown = (event) => {
		let step = { ArrowLeft: -1, ArrowUp: -1, PageUp: -1, ArrowRight: 1, ArrowDown: 1, PageDown: 1 }[event.key];
		if (!step && event.key != "Escape") return;
		event.preventDefault();
		step ? turn(step) : close();
	};
	viewer.onwheel = (event) => {
		event.preventDefault();
		if (!event.deltaY || Date.now() - turned < 200) return;
		turned = Date.now();
		turn(Math.sign(event.deltaY));
	};
	behind.forEach(node => node.inert = true);
	box.append(viewer);
	turn(0);
}

function openFan({ win, box, el, drawPage }, thumb, match) {
	const SIZE = 7, STEP = 11, LEAN = 10, HEIGHT = 160;
	let zoom = Math.min(2.9, (win.innerHeight - 20) / HEIGHT);
	let total = match.pages || 1, size = Math.min(SIZE, total), start = 0, leaving;
	let { left, top, width } = thumb.getBoundingClientRect();
	let middle = Math.max(150, top - 98);
	let cards = Array.from({ length: size }, (_, i) => {
		let face = el("div", { className: "face" }, el("b"));
		let card = el("div", { className: "card" }, face, el("div", { className: "edge" }));
		card.style.setProperty("--angle", (i - (size - 1) / 2) * STEP + (size > 1 ? LEAN : 0) + "deg");
		card.style.animationDelay = i * 30 + "ms";
		card.onmouseenter = () => {
			let { y, height } = card.getBoundingClientRect();
			let center = y + height / 2, margin = HEIGHT * zoom / 2 + 10;
			face.style.setProperty("--shift", Math.max(margin, Math.min(win.innerHeight - margin, center)) - center + "px");
		};
		card.onclick = () => {
			close();
			openViewer({ win, box, el, drawPage }, match, start + i + 1);
		};
		return card;
	});
	let fan = el("div", { className: "fan" }, ...cards);
	fan.style.setProperty("--zoom", zoom);
	fan.style.left = left + width / 2 + "px";
	fan.style.top = middle + "px";

	let deal = () => {
		let first = start;
		cards.forEach(async (card, i) => {
			let number = first + i + 1, face = card.firstChild;
			face.firstChild.textContent = number;
			face.style.backgroundImage = "";
			let src = await drawPage(match, number, () => fan.isConnected && start == first);
			if (src && start == first) face.style.backgroundImage = `url(${src})`;
		});
	};
	let turned = 0;
	fan.onwheel = (event) => {
		event.preventDefault();
		let next = Math.max(0, Math.min(total - size, start + Math.sign(event.deltaY) * SIZE));
		if (next == start || Date.now() - turned < 250) return;
		turned = Date.now();
		start = next;
		deal();
	};

	let close = () => {
		win.clearTimeout(leaving);
		fan.remove();
		thumb.classList.remove("open");
	};
	thumb.onmouseleave = fan.onmouseleave = () => leaving = win.setTimeout(close, 180);
	fan.onmouseenter = () => win.clearTimeout(leaving);
	thumb.closest("main").onscroll = close;
	thumb.classList.add("open");
	box.append(fan);
	deal();
	return { close, stay: () => win.clearTimeout(leaving) };
}

const CSS = `
#everything-pdf {
	--text: light-dark(#1d1d1f, #f5f5f7); --gray: light-dark(#86868b, #98989d); --blue: light-dark(#007aff, #0a84ff);
	--card: light-dark(#fff, #2c2c2e); --line: light-dark(#0000001a, #ffffff1f);
	width: min(820px, 94vw); max-height: 80vh; padding: 0; border: 0; border-radius: 14px; overflow: hidden;
	background: light-dark(#f5f5f7, #1c1c1e); color: var(--text); box-shadow: 0 20px 60px #0005;
	font: 13px/1.4 "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif;
	&[open] { display: flex; flex-direction: column; }
	&:focus-visible { outline: none; }
	&::backdrop { background: #0003; }
	h1 { margin: 0; padding: 22px 24px 4px; font-size: 20px; font-weight: 700; }
	p { margin: 0; padding: 0 24px; color: var(--gray); }
	p:not(:empty) { padding-bottom: 12px; }
	main { overflow: auto; padding: 0 24px 20px; }
	h2 { margin: 18px 12px 6px; font-size: 12px; font-weight: 400; color: var(--gray); }
	ul { margin: 0; padding: 0; list-style: none; border-radius: 10px; background: var(--card); }
	li { display: flex; align-items: center; gap: 14px; padding: 12px 14px; }
	li + li { border-top: 1px solid var(--line); }
	label, .file { flex: 1 1 0; min-width: 0; display: grid; justify-items: start; gap: 3px; font-size: 11px; color: var(--gray); }
	label > *, .file > * { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.title { font-size: 13px; font-weight: 600; color: var(--text); }
	.name { font-size: 12px; overflow-wrap: anywhere; }
	.file > .name:not(:last-child) { color: var(--text); }
	.title, .name { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
	label + .file { padding-left: 98px; }
	.page { transition: scale .2s cubic-bezier(.2, .9, .3, 1.3); width: 84px; height: 112px; border-radius: 4px; background: #fff center top / cover; box-shadow: 0 0 0 1px var(--line), 0 2px 6px #0003; }
	.pager { display: flex; justify-content: space-between; align-items: center; margin: 4px -8px 0; font-size: 11px; color: var(--gray); white-space: nowrap; }
	.pager button { padding: 0 8px 2px; font-size: 16px; line-height: 18px; }
	.page:is(:hover, .open) { scale: 1.12; }
	.fan { position: fixed; width: 0; height: 0; pointer-events: none; }
	.card { position: absolute; left: -60px; top: -80px; width: 120px; height: 160px;
		transform-origin: 50% 360px; transform: rotate(var(--angle)); animation: everything-pdf-fan .35s cubic-bezier(.2, .9, .3, 1.2) backwards; }
	.card:hover { z-index: 1; }
	.edge { position: absolute; inset: 0 auto 0 0; width: 70px; pointer-events: auto; cursor: pointer; }
	.card:last-child .edge { width: 100%; }
	.face { height: 100%; border-radius: 6px; background: #fff center top / cover; box-shadow: 0 0 0 .5px #0003, 0 4px 16px #0004;
		pointer-events: none; transition: transform .22s cubic-bezier(.2, .9, .3, 1.15), border-radius .22s; }
	.card:hover .face { transform: rotate(calc(-1 * var(--angle))) translateY(var(--shift, 0)) scale(var(--zoom)); border-radius: 3px; box-shadow: 0 0 0 .5px #0003, 0 6px 20px #0006; }
	.face b { position: absolute; left: 6px; bottom: 6px; padding: 0 6px; border-radius: 99px; background: #3a3a3ccc; color: #fff; font-size: 10px; font-weight: 500; line-height: 16px; }
	.card:hover b { background: var(--blue); scale: .5; transform-origin: 0 100%; left: 3px; bottom: 3px; }
	.viewer { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; gap: 24px; background: #000000b3; outline: none; animation: everything-pdf-fade .2s; }
	figure { margin: 0; display: grid; justify-items: center; gap: 10px; animation: everything-pdf-grow .3s cubic-bezier(.2, .9, .3, 1.1); }
	figure img { height: calc(100vh - 72px); max-width: calc(100vw - 180px); object-fit: contain; border-radius: 6px; }
	figure img:not([src]) { visibility: hidden; }
	figcaption { display: flex; gap: 16px; padding: 3px 16px; border-radius: 99px; background: #2c2c2e; font-size: 13px; color: #ffffffb3; }
	figcaption button { color: #fff; }
	.arrow { width: 44px; height: 44px; border-radius: 50%; background: #ffffff26; color: #fff; font-size: 26px; line-height: 40px; text-align: center; }
	input { appearance: none; flex: none; width: 18px; height: 18px; margin: 0; border: 1.5px solid var(--gray); border-radius: 50%; }
	input:disabled { visibility: hidden; }
	input:checked { border-color: var(--blue); background: var(--blue) center / 12px no-repeat
		url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none' stroke='white' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'><path d='M2.5 6.5 5 9l4.5-6'/></svg>"); }
	button { all: unset; flex: none; color: var(--blue); }
	button:not(.page):hover { opacity: .7; }
	:is(button, input):focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
	footer { display: flex; justify-content: flex-end; align-items: center; gap: 20px; padding: 14px 24px; border-top: 1px solid var(--line); }
	.online { margin-right: auto; }
	button:disabled { opacity: .4; }
	.primary { padding: 6px 16px; border-radius: 99px; background: var(--blue); color: #fff; font-weight: 600; }
}
@keyframes everything-pdf-fade { from { opacity: 0; } }
@keyframes everything-pdf-grow { from { transform: scale(.85); } }
@keyframes everything-pdf-fan { from { opacity: 0; transform: translateY(110px) scale(.5); } }`;

function dialog(win, title, rows, { note, local, label }) {
	Zotero.hideZoteroPaneOverlays();
	let el = (tag, props = {}, ...children) => {
		let node = Object.assign(win.document.createElementNS(HTML, tag), props);
		node.append(...children);
		return node;
	};
	return new Promise((resolve) => {
		let button = (textContent, onclick, className = "") => el("button", { textContent, onclick, className });
		let main = el("main");
		let list, group, renderer;
		let drawing = Promise.resolve();
		let drawPage = (match, number, wanted = () => true, width = 800) => {
			let images = width == 800 ? match.images ??= {} : {};
			return images[number] || (drawing = drawing.then(async () => {
				if (!box.open || !wanted()) return null;
				return images[number] ??= await (await renderer)(match.path, number, width);
			}).catch(e => void Zotero.logError(e)));
		};
		for (let row of rows) {
			if (row.group != group) {
				group = row.group;
				main.append(el("h2", { textContent: group }), list = el("ul"));
			}
			let { item, matches } = row;
			let pages = item.getField("pages");
			let paper = el("label", {},
				el("div", { className: "title" }, plain(item.getField("title"))),
				el("div", {}, [
					item.getField("firstCreator"), item.getField("year"), pages && "pp. " + pages,
					row.attached && "attached PDF missing", local && row.old && (row.real ? "wrong PDF attached" : "PDF attached")
				].filter(Boolean).join(" · ")));
			let name = row.name = el("div", { className: "name" }, row.keep ? "No other copy on this computer" : "No match on this computer");
			let file = el("div", { className: "file" }, name);
			let line = row.line = el("li", {}, paper, file);
			if (matches) {
				let n = 0, match, timer, fan;
				let info = el("div"), position = el("span");
				let page = button("", () => {
					win.clearTimeout(timer);
					fan?.close();
					openViewer({ win, box, el, drawPage }, match, 1);
				}, "page");
				page.onmouseenter = () => {
					if (page.classList.contains("open")) return fan.stay();
					timer = win.setTimeout(() => fan = openFan({ win, box, el, drawPage }, page, match), 150);
					page.onmouseleave = () => win.clearTimeout(timer);
				};
				let link = button("", () => {
					if (local) return Zotero.File.reveal(match.path);
					box.close();
					win.ZoteroPane.selectItem(item.id);
				});
				let turn = (step) => {
					fan?.close();
					n = (n + step + matches.length) % matches.length;
					match = matches[n];
					row.path = file.title = match.path;
					name.textContent = row.detail || PathUtils.filename(match.path);
					info.textContent = [match.pages && count(match.pages, "page"), match.size && fileSize(match.size)].filter(Boolean).join(" · ");
					link.textContent = local ? PathUtils.parent(match.path) : "Show in Zotero";
					position.textContent = `${n + 1} of ${matches.length}`;
				};
				row.draw = async () => {
					let current = match;
					let src = await drawPage(current, 1, () => row.visible);
					if (match == current) page.style.backgroundImage = src ? `url(${src})` : "";
				};
				let arrow = (label, title, step) => Object.assign(button(label, () => { turn(step); row.draw(); }), { title });
				turn(0);
				file.before(el("div", {}, page, matches.length > 1
					? el("div", { className: "pager" }, arrow("‹", "Previous match", -1), position, arrow("›", "Next match", 1))
					: ""));
				file.append(info, link);
			}
			if (label) {
				let check = el("input", { type: "checkbox", checked: !!row.checked, disabled: row.checked === undefined, id: "everything-pdf-" + item.id });
				check.onchange = () => { row.checked = check.checked; update(); };
				paper.htmlFor = check.id;
				line.prepend(check);
			}
			list.append(line);
		}
		let ok = button("Done", () => box.close(label ? "ok" : ""), "primary");
		let update = () => {
			let picked = rows.filter(row => row.checked);
			ok.textContent = label(picked);
			ok.disabled = !picked.length;
		};
		let footer = el("footer", {}, ok);
		if (label) {
			footer.prepend(button(local ? "Cancel" : "Done", () => box.close()));
			update();
		}
		let online = rows.filter(row => !row.matches && !row.keep && (row.old
			? Zotero.Attachments.getFileResolvers(row.item).length : Zotero.Attachments.canFindFileForItem(row.item)));
		if (online.length) {
			let search = button(`Search online for ${online.length}`, async () => {
				search.disabled = true;
				let missing = online.filter(row => !row.old).map(row => row.item);
				for (let item of missing) await log("Sent to Zotero's online search", item);
				if (missing.length) Zotero.Attachments.addAvailableFiles(missing).catch(Zotero.logError);
				for (let row of online.filter(row => row.old)) {
					row.name.textContent = "Searching online…";
					try {
						let added = await Zotero.Attachments.addAvailableFile(row.item);
						await log(added ? "Downloaded" : "Not found online", row.item, ...added ? [added.getFilePath()] : []);
						if (added) await retire(row);
						row.name.textContent = added ? "Replaced with the PDF found online" : "Not found online";
					}
					catch (e) {
						Zotero.logError(e);
						row.name.textContent = "Online search failed";
						await log("Failed", row.item, "online search", e.message);
					}
				}
			}, "online");
			footer.prepend(search);
		}
		let box = el("dialog", { id: "everything-pdf" }, el("style", { textContent: CSS }), el("h1", { textContent: title }), el("p", { textContent: note || "" }), main, footer);
		box.addEventListener("close", () => {
			box.remove();
			resolve(box.returnValue == "ok");
		});
		win.document.documentElement.append(box);
		box.showModal();
		renderer = openRenderer(box, el);
		let observer = new win.IntersectionObserver((entries) => {
			for (let { isIntersecting, target } of entries) {
				let row = rows.find(row => row.line == target);
				if (row.visible = isIntersecting) row.draw();
			}
		});
		for (let row of rows) {
			if (row.draw) observer.observe(row.line);
		}
		ok.focus({ focusVisible: false });
	});
}

function showProgress(win, text) {
	Zotero.showZoteroPaneProgressMeter(text, true);
	win.document.getElementById("zotero-pane-progressmeter").style.cssText
		= "appearance: none; height: 6px; margin: 8px 0 4px; border: 0; border-radius: 3px; overflow: hidden; background: #8884;";
}

async function run(win, command) {
	let message;
	try {
		showProgress(win, "Reading PDFs…");
		let items = win.ZoteroPane.getSelectedItems().map(item => item.topLevelItem)
	.filter((item, i, all) => item.isRegularItem() && all.indexOf(item) == i);
		await Zotero.Items.loadDataTypes(items);
		message = items.length ? await command(win, items) : "Select one or more papers first.";
	}
	catch (e) {
		Zotero.logError(e);
		message = e.message;
	}
	finally {
		Zotero.hideZoteroPaneOverlays();
	}
	if (message) Services.prompt.alert(win, "Everything PDF", message);
}

function onMainWindowLoad({ window: win }) {
	for (let [id, [label, command]] of Object.entries(MENUS)) {
		let menu = win.document.createXULElement("menuitem");
		menu.id = id;
		menu.className = "menuitem-iconic";
		menu.style.listStyleImage = `url("${icon}")`;
		menu.style.setProperty("--menuitem-icon", `url("${icon}")`);
		menu.setAttribute("label", label);
		menu.addEventListener("command", () => run(win, command));
		win.document.getElementById("zotero-itemmenu").append(menu);
	}
}

function onMainWindowUnload({ window: win }) {
	for (let id in MENUS) win.document.getElementById(id)?.remove();
}

function startup({ id, rootURI }) {
	stopped = false;
	let defaults = Services.prefs.getDefaultBranch(PREFS);
	defaults.setStringPref("skipFolders", "");
	defaults.setStringPref("maxSize", "80");
	defaults.setBoolPref("log", true);
	Zotero.PreferencePanes.register({ pluginID: id, src: "settings.xhtml" });
	icon = rootURI + "icon.svg";
	Zotero.getMainWindows().forEach(window => onMainWindowLoad({ window }));
	queue = Zotero.uiReadyPromise.then(() => installES(rootURI));
	log();
	read(listPDFs, true).catch(Zotero.logError);
}

function shutdown() {
	stopped = true;
	Zotero.getMainWindows().forEach(window => onMainWindowUnload({ window }));
}

function install() {}
function uninstall() {}
