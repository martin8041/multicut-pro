// Minimal XML DOM for running js/xmeml.js under Node (offline tests).
// Covers exactly what the engine uses: DOMParser / XMLSerializer, element
// tree edits, cloneNode, textContent, tag-name querySelectorAll.
'use strict';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e] != null ? ENT[e] : m));
const escText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = s => escText(s).replace(/"/g, '&quot;');

class Node {
  constructor(type, doc) { this.nodeType = type; this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get firstElementChild() { return this.childNodes.find(n => n.nodeType === 1) || null; }
  get nextElementSibling() {
    const p = this.parentNode; if (!p) return null;
    const a = p.childNodes; for (let i = a.indexOf(this) + 1; i < a.length; i++) if (a[i].nodeType === 1) return a[i];
    return null;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 4) return this.data;
    return this.childNodes.map(n => (n.nodeType === 8 || n.nodeType === 7) ? '' : n.textContent).join('');
  }
  set textContent(v) {
    if (this.nodeType === 3 || this.nodeType === 4) { this.data = String(v); return; }
    this.childNodes.forEach(n => { n.parentNode = null; });
    this.childNodes = [];
    if (String(v) !== '') this.appendChild(this.ownerDocument.createTextNode(String(v)));
  }
  _take(n) { // detach n (or a fragment's children) -> array of nodes to insert
    if (n.nodeType === 11) { const kids = n.childNodes.slice(); n.childNodes = []; kids.forEach(k => { k.parentNode = null; }); return kids; }
    if (n.parentNode) n.parentNode.removeChild(n);
    return [n];
  }
  appendChild(n) { const ks = this._take(n); ks.forEach(k => { k.parentNode = this; this.childNodes.push(k); }); return n; }
  insertBefore(n, ref) {
    if (!ref) return this.appendChild(n);
    const ks = this._take(n), i = this.childNodes.indexOf(ref);
    if (i < 0) throw new Error('insertBefore: not a child');
    ks.forEach(k => { k.parentNode = this; });
    this.childNodes.splice(i, 0, ...ks);
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i < 0) throw new Error('removeChild: not a child');
    this.childNodes.splice(i, 1); n.parentNode = null; return n;
  }
  replaceChild(n, old) { this.insertBefore(n, old); return this.removeChild(old); }
  _walk(fn) { for (const c of this.childNodes) if (c.nodeType === 1) { fn(c); c._walk(fn); } }
  getElementsByTagName(tag) { const out = []; this._walk(e => { if (tag === '*' || e.tagName === tag) out.push(e); }); return out; }
  querySelectorAll(sel) {
    if (!/^[\w:-]+$/.test(sel)) throw new Error('minidom: only tag selectors, got ' + sel);
    return this.getElementsByTagName(sel);
  }
}

class Element extends Node {
  constructor(tag, doc) { super(1, doc); this.tagName = tag; this.attrs = []; }
  getAttribute(k) { const a = this.attrs.find(x => x[0] === k); return a ? a[1] : null; }
  setAttribute(k, v) { const a = this.attrs.find(x => x[0] === k); if (a) a[1] = String(v); else this.attrs.push([k, String(v)]); }
  hasAttribute(k) { return this.attrs.some(x => x[0] === k); }
  removeAttribute(k) { this.attrs = this.attrs.filter(x => x[0] !== k); }
  cloneNode(deep) {
    const e = new Element(this.tagName, this.ownerDocument);
    e.attrs = this.attrs.map(a => a.slice());
    if (deep) this.childNodes.forEach(c => e.appendChild(c.cloneNode(true)));
    return e;
  }
}

class CharData extends Node {
  constructor(type, data, doc) { super(type, doc); this.data = data; }
  cloneNode() { return new CharData(this.nodeType, this.data, this.ownerDocument); }
}

class Fragment extends Node {
  constructor(doc) { super(11, doc); }
  cloneNode(deep) { const f = new Fragment(this.ownerDocument); if (deep) this.childNodes.forEach(c => f.appendChild(c.cloneNode(true))); return f; }
}

class Document extends Node {
  constructor() { super(9, null); this.ownerDocument = this; this.prolog = ''; }
  get documentElement() { return this.firstElementChild; }
  createElement(tag) { return new Element(tag, this); }
  createTextNode(s) { return new CharData(3, String(s), this); }
  createDocumentFragment() { return new Fragment(this); }
}

function parse(xml) {
  const doc = new Document();
  let i = 0, cur = doc;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { if (cur !== doc) cur.appendChild(doc.createTextNode(decode(xml.slice(i)))); break; }
    if (lt > i && cur !== doc) cur.appendChild(doc.createTextNode(decode(xml.slice(i, lt))));
    if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt); if (cur === doc && !doc.documentElement) doc.prolog += xml.slice(lt, e + 2) + '\n'; i = e + 2;
    } else if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt); cur.appendChild(new CharData(8, xml.slice(lt + 4, e), doc)); i = e + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt); cur.appendChild(new CharData(4, xml.slice(lt + 9, e), doc)); i = e + 3;
    } else if (xml.startsWith('<!', lt)) {
      const e = xml.indexOf('>', lt); if (cur === doc) doc.prolog += xml.slice(lt, e + 1) + '\n'; i = e + 1;
    } else if (xml[lt + 1] === '/') {
      const e = xml.indexOf('>', lt), tag = xml.slice(lt + 2, e).trim();
      if (cur.tagName !== tag) throw new Error('minidom: </' + tag + '> closes <' + cur.tagName + '>');
      cur = cur.parentNode; i = e + 1;
    } else {
      let j = lt + 1, q = null;
      while (j < n) { const c = xml[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; j++; }
      let body = xml.slice(lt + 1, j); const self = body.endsWith('/');
      if (self) body = body.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(body);
      const el = doc.createElement(m[1]);
      const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g; let a;
      while ((a = re.exec(body.slice(m[1].length)))) el.setAttribute(a[1], decode(a[3] != null ? a[3] : a[4]));
      cur.appendChild(el);
      if (!self) cur = el;
      i = j + 1;
    }
  }
  return doc;
}

function serialize(node) {
  switch (node.nodeType) {
    case 9: return node.prolog + node.childNodes.map(serialize).join('');
    case 11: return node.childNodes.map(serialize).join('');
    case 3: return escText(node.data);
    case 4: return '<![CDATA[' + node.data + ']]>';
    case 8: return '<!--' + node.data + '-->';
    default: {
      const at = node.attrs.map(a => ' ' + a[0] + '="' + escAttr(a[1]) + '"').join('');
      return node.childNodes.length ? '<' + node.tagName + at + '>' + node.childNodes.map(serialize).join('') + '</' + node.tagName + '>' : '<' + node.tagName + at + '/>';
    }
  }
}

class DOMParser { parseFromString(s) { return parse(s); } }
class XMLSerializer { serializeToString(n) { return serialize(n); } }
module.exports = { DOMParser, XMLSerializer };
