// Run the XML engine outside Premiere:
//   node test/xmeml_cli.js jobs.json
// jobs.json: [{ src, opts, out }] -- each src XML is transformed with the
// recorded options and written to out. Prints one JSON line of stats per job.
'use strict';
const fs = require('fs');
const { DOMParser, XMLSerializer } = require('./minidom.js');
global.DOMParser = DOMParser;
global.XMLSerializer = XMLSerializer;
const MCXml = require('../js/xmeml.js').MCXml;

const jobs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let failed = 0;
for (const j of jobs) {
  try {
    const res = MCXml.transform(fs.readFileSync(j.src, 'utf8'), j.opts);
    fs.writeFileSync(j.out, res.xml);
    console.log(JSON.stringify({ out: j.out, stats: res.stats }));
  } catch (e) {
    failed++;
    console.log(JSON.stringify({ out: j.out, error: String(e && e.stack || e) }));
  }
}
process.exit(failed ? 1 : 0);
