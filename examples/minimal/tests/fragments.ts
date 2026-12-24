/** Fragments of HTML, and what `getByRole` of a browser finds of each. */

// The names are all different, so that each finds one element.
export const FOUND: [html: string, role: string, name: string][] = [
  [`<button><svg role="img" aria-label="Gear"></svg></button>`, "button", "Gear"],
  [`<button><svg><title>Pin</title></svg></button>`, "button", "Pin"],
  [`<a href="#"><img alt="Home" src="data:,"></a>`, "link", "Home"],
  [`<button><span hidden>not</span>Shown 1</button>`, "button", "Shown 1"],
  [`<button><span style="display: none">not</span>Shown 2</button>`, "button", "Shown 2"],
  [`<button><span style="visibility: hidden">not</span>Shown 3</button>`, "button", "Shown 3"],
  [`<button><span aria-label="Label">raw</span> tail</button>`, "button", "Label tail"],
  [`<button>First<br>Second</button>`, "button", "First Second"],
  [`<button><div>Third</div><div>Fourth</div></button>`, "button", "Third Fourth"],
  [`<button><span>Fi</span><span>fth</span></button>`, "button", "Fifth"],
  [`<label>Pick <select><option>AA</option><option>BB</option></select></label>`, "combobox", "Pick"],
  [`<label>Bio <textarea>content</textarea></label>`, "textbox", "Bio"],
  [`<label for="two">Label 1</label><label for="two">Label 2</label><input id="two">`, "textbox", "Label 1 Label 2"],
  [`<label for="star"><span aria-hidden="true">*</span>Required</label><input id="star">`, "textbox", "Required"],
  [`<input placeholder="Hint" title="Title">`, "textbox", "Title"],
  [`<input type="number" placeholder="Amount">`, "spinbutton", "Amount"],
  [`<div role="switch">Wi-Fi</div>`, "switch", "Wi-Fi"],
  [`<div role="checkbox">Agree</div>`, "checkbox", "Agree"],
  [`<div role="radio">Red</div>`, "radio", "Red"],
  [`<div role="tooltip">Tip</div>`, "tooltip", "Tip"],
  [`<table><tr><th>Milk</th><td>2</td></tr></table>`, "rowheader", "Milk"],
  [`<table><tr><th>Eggs</th><td>12</td></tr></table>`, "row", "Eggs 12"],
  [`<table><tr><th scope="col">Price</th></tr></table>`, "columnheader", "Price"],
  [`<table role="grid"><tr><td>Square</td></tr></table>`, "gridcell", "Square"],
  [`<table><caption>Stock</caption><tr><td>x</td></tr></table>`, "table", "Stock"],
  [`<select size="3" aria-label="Sizes"><option>S</option></select>`, "listbox", "Sizes"],
  [`<input type="file" aria-label="Attach">`, "button", "Attach"],
  [`<input list="known" aria-label="City"><datalist id="known"><option>x</option></datalist>`, "combobox", "City"],
  [`<img title="Chart" src="data:,">`, "image", "Chart"],
  [`<figure><figcaption>Figure 1</figcaption></figure>`, "figure", "Figure 1"],
  [`<div role="foo button">Fallback</div>`, "button", "Fallback"],
  [`<button role="presentation">Still here</button>`, "button", "Still here"],
  [`<span id="far" hidden>Far away</span><button aria-labelledby="far">x</button>`, "button", "Far away"],
  [`<label style="visibility: hidden" for="unseen">Unseen label</label><input id="unseen" placeholder="Not this">`, "textbox", "Unseen label"],
  [`<label style="visibility: hidden" for="nested"><b>Nested</b> label</label><input id="nested">`, "textbox", "Nested label"],
  [`<img alt="" title="Decorated" src="data:,">`, "image", "Decorated"],
  [`<fieldset><legend style="visibility: hidden">Unseen legend</legend></fieldset>`, "group", "Unseen legend"],
  [`<span id="apart" hidden>Far<div>apart</div><style>x {}</style></span><button aria-labelledby="apart">x</button>`, "button", "Far apart"],
  [`<button><style>x {}</style><script>x</script>Styled</button>`, "button", "Styled"],
  [`<button><span aria-labelledby="point">raw</span></button><p id="point">Pointed</p>`, "button", "Pointed"],
  [`<svg role="img"><title>Drawn</title></svg>`, "image", "Drawn"],
  [`<button><i title="Bold"></i></button>`, "button", "Bold"],
  [`<button><img title="Print" src="data:,"></button>`, "button", "Print"],
  [`<table><tr><td><input value="Typed"></td><td>x</td></tr></table>`, "row", "Typed x"],
  [`<table><tr><td><select><option>No</option><option selected>Yes</option></select></td><td>y</td></tr></table>`, "row", "Yes y"],
  [`<table><tr><td><input type="submit"></td><td>z</td></tr></table>`, "row", "Submit z"],
  [`<table><tr><td><input style="-webkit-text-security: disc" value="hunter2"></td><td>masked</td></tr></table>`, "row", "masked"],
  [`<div role="treeitem">src<div role="group"><div role="treeitem">a.ts</div></div></div>`, "treeitem", "src"],
  [`<div role="menuitem">File<div role="menu"><div role="menuitem">Open</div></div></div>`, "menuitem", "File"],
  [`<div role="tab">Mail <span role="status">3</span></div>`, "tab", "Mail"],
  [`<div role="link">Pay <fieldset><legend>Card</legend>x</fieldset></div>`, "link", "Pay Card"],
  [`<button>Now <span role="alert" title="Late">x</span></button>`, "button", "Now Late"],
  [`<table><tr><th scope="row">Row head</th></tr></table>`, "rowheader", "Row head"],
  [`<table><tr><th scope="col">Column head</th><td>x</td></tr></table>`, "columnheader", "Column head"],
  [`<ul role="presentation" aria-live="polite"><li aria-label="Still a list"></li></ul>`, "listitem", "Still a list"],
  [`<a role="none" href="#">Still a link</a>`, "link", "Still a link"],
  [`<h3 role="none" aria-describedby="point">Still a heading</h3>`, "heading", "Still a heading"],
  [`<search aria-label="Searching"></search>`, "search", "Searching"],
  [`<address aria-label="Office"></address>`, "group", "Office"],
  [`<section title="Titled"></section>`, "region", "Titled"],
  [`<iframe role="presentation" title="Framed" srcdoc="<button>In a frame</button>"></iframe>`, "button", "In a frame"],
  [`<header aria-label="Of the page"></header>`, "banner", "Of the page"],
  [`<footer aria-label="End of the page"></footer>`, "contentinfo", "End of the page"],
  // These two are made by the script below, in shadow roots.
  ["", "button", "Slotted in"],
  ["", "button", "From the root"],
];

/** What is not there, or not with that role. */
export const ABSENT: [html: string, role: string, name: string][] = [
  [`<article><header aria-label="By me"></header><footer aria-label="Bye"></footer></article>`, "banner", "By me"],
  ["", "contentinfo", "Bye"],
  ["", "banner", "In the root"],
  [`<table role="presentation"><tr><td>Loose cell</td></tr></table>`, "cell", "Loose cell"],
  [`<ul role="none"><li aria-label="Loose item"></li></ul>`, "listitem", "Loose item"],
  [`<button role="presentation" disabled>Nobody</button>`, "button", "Nobody"],
  [`<img alt="" src="data:,">`, "image", ""],
];

/** Shows them all in the page. */
export const SHOW_FRAGMENTS = `(() => {
  const all = document.createElement("div");
  all.innerHTML = ${JSON.stringify([...FOUND, ...ABSENT].map(([html]) => `<div>${html}</div>`).join(""))};
  document.body.append(all);
  const host = (parent, inside, html) => {
    const el = document.createElement("div");
    el.textContent = inside;
    el.attachShadow({ mode: "open" }).innerHTML = html;
    parent.append(el);
  };
  host(all, "Slotted in", "<button><slot>Nothing</slot></button>");
  const button = document.createElement("button");
  host(button, "", "From the root");
  all.append(button);
  const article = document.createElement("article");
  host(article, "", '<header aria-label="In the root"></header>');
  all.append(article);
  return "shown";
})()`;
