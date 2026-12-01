// Exercise the serialized probes against real browser layout before the matrix.
export function commissionRenderedProbes(inspect) {
  document.body.innerHTML = `
    <style>
      #menu, #dock { position: absolute; left: 20px; width: 160px; }
      #menu { top: 20px; height: 80px; z-index: 2; background: white; }
      #dock { top: 80px; height: 40px; z-index: 1; background: gray; }
      #row { display: flex; }
      table { table-layout: fixed; width: 120px; }
      code { overflow-wrap: anywhere; }
    </style>
    <div id="menu"><button id="target"><span>Nested label</span></button></div><div id="dock"></div>
    <div id="row"><button>First</button><button id="peer">Second</button></div>
    <table id="table"><tbody><tr><td><code>long_unbroken_filing_identifier</code></td><td>Note</td></tr></tbody></table>
    <div id="copy">Read the report<span hidden aria-label="$deep-research">은(는)</span></div>
  `;
  const byId = id => document.getElementById(id);
  const hit = { kind: "hit", root: "#target" };
  const overlap = { kind: "overlap", root: "#menu", dock: "#dock" };
  const row = { kind: "row", root: "#row", controls: "button", count: 2, maxDeltaPx: 1 };
  const table = { kind: "table", root: "#table", literal: "long_unbroken_filing_identifier", neighbor: "Note" };
  const copy = { kind: "copy", root: "#copy" };
  let checks = 0;
  const pass = request => { inspect(request); checks++; };
  const reject = (request, message) => {
    try { inspect(request); }
    catch (error) {
      if (!error.message.includes(message)) throw error;
      checks++;
      return;
    }
    throw new Error(`Probe accepted a commissioned fault: ${message}`);
  };
  pass(hit);
  pass(overlap);
  byId("dock").style.zIndex = 3;
  pass(hit);
  reject(overlap, "Target is covered");
  pass(row);
  byId("peer").style.transform = "translateY(4px)";
  reject(row, "Row centers differ");
  byId("peer").remove();
  reject(row, "Unexpected rendered selector count");
  pass(table);
  document.querySelector("#table code").style.whiteSpace = "nowrap";
  reject(table, "Content escaped its table cell");
  pass(copy);
  byId("copy").firstChild.textContent = "보고서은(는)";
  reject(copy, "Unrendered interface token");
  byId("copy").firstChild.textContent = "Read the report";
  byId("copy").setAttribute("aria-label", "$deep-research");
  reject(copy, "Unrendered interface token");
  return checks;
}
