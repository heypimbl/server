import { afterEach, test, vi } from "vitest";
import { strict as assert } from "node:assert";
import { chromium } from "playwright";
import { submitServiceRequest, type ProblemRequest } from "./problem.js";
import options from "./options.js";
import { solveCaptcha } from "./captcha.js";
import { reverseGeocodeMapsco } from "./geocode.js";

vi.mock("./captcha.js", () => ({ solveCaptcha: vi.fn().mockResolvedValue("mock-token") }));

const fixture = String.raw`
<main id="app"></main>
<script>
  const app = document.querySelector("#app");
  const show = (markup) => { app.innerHTML = markup; };
  const next = (handler) => { app.querySelector("#next").onclick = handler; };
  const nextButton = '<button id="next">Next</button>';
  const dropdown = (id, label) => '<div id="' + id + '"><div role="combobox" onclick="this.querySelector(\'ul\').hidden=false"><button>Choose</button><ul hidden><li role="option" onclick="event.stopPropagation();this.closest(\'[role=combobox]\').classList.add(\'selected\');this.parentNode.hidden=true">' + label + '</li></ul></div></div>';

  show('<button id="expand">Report Illegally Parked Vehicles</button><a hidden>Report illegal parking.</a>');
  app.querySelector("#expand").onclick = () => { app.querySelector("a").hidden = false; };
  app.querySelector("a").onclick = what;
  function what() {
    show(dropdown("n311_problemdetailid", "Parking Permit Improper Use") +
      '<div id="n311_datetimeobserved_datepicker"><input type="text" readonly></div>' +
      '<label for="desc">Description</label><textarea id="desc"></textarea>' + nextButton);
    const input = app.querySelector("input");
    input.onclick = () => app.insertAdjacentHTML("beforeend", '<div class="dp__menu">' +
      '<button aria-label="Open years overlay">2025</button><button aria-label="Open months overlay">Nov</button>' +
      '<div class="dp__cell_inner">3</div><button aria-label="Open time picker">Time</button>' +
      '<button aria-label="Switch AM/PM mode">AM</button>' +
      '<button aria-label="Open hours overlay">Hour</button><button aria-label="Open minutes overlay">Minute</button>' +
      '<button aria-label="Increment minutes">+</button><div class="dp__overlay_cell">11</div><div class="dp__overlay_cell">50</div>' +
      '<button onclick="document.querySelector(\'#n311_datetimeobserved_datepicker input\').value=\'11/03/2025, 11:51 AM\';this.parentNode.remove()">Select</button></div>');
    next(() => {
      if (app.querySelector(".selected") && input.value && app.querySelector("#desc").value === "Parked in no standing zone") where();
    });
  }
  function where() {
    show(dropdown("n311_locationtypeid", "Street/Sidewalk") +
      '<button id="SelectAddressWhere">Search</button><input id="address-search-box-input" hidden>' +
      '<ul hidden><li class="vue-address-search-results-item">382 BRIDGE STREET, BROOKLYN</li></ul>' +
      '<button hidden id="select">Select Address</button>' + nextButton);
    const input = app.querySelector("input");
    const button = app.querySelector("#select");
    app.querySelector("#SelectAddressWhere").onclick = () => { input.hidden = false; };
    input.onkeyup = () => { app.querySelector(".vue-address-search-results-item").parentNode.hidden = false; };
    app.querySelector(".vue-address-search-results-item").onclick = () => { button.hidden = false; };
    button.onclick = () => { button.dataset.selected = "true"; };
    next(() => { if (button.dataset.selected) who(); });
  }
  function who() {
    show('<input type="radio" name="n311_portalsubmitanonymous" value="true">' + nextButton);
    next(() => { if (app.querySelector("input").checked) review(); });
  }
  function review() {
    show('<input type="radio" value="YES"><button id="submit" disabled>Complete and Submit</button>');
    const button = app.querySelector("#submit");
    const attachments = app.querySelector("input");
    attachments.onchange = () => { button.textContent = "Continue"; };
    const confirm = () => show('<label for="number">SR Number</label><input id="number" value="311-12345678">');
    button.onclick = () => {
      window.submitClicked = true;
      if (!attachments.checked) return confirm();
      show('<button id="add">Add Attachment</button><button id="finish" disabled>Complete and Submit</button>');
      app.querySelector("#finish").onclick = confirm;
      app.querySelector("#add").onclick = () => {
        app.insertAdjacentHTML("beforeend", '<div class="modal-dialog"><input type="file"><button>Add Attachment</button></div>');
        app.querySelector(".modal-dialog button").onclick = () => {
          if (app.querySelector("input").files.length !== 1) return;
          app.querySelector(".modal-dialog").remove();
          app.querySelector("#finish").disabled = false;
        };
      };
    };
    window.grecaptcha = { render() {} };
    window.recaptchaReady = () => window.grecaptcha.render(app, {
      sitekey: "mock-key",
      callback(token) { if (token === "mock-token") button.disabled = false; },
    });
    window.recaptchaReady();
  }
</script>
`;

let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
afterEach(async () => {
  options.noSubmit = true;
  vi.clearAllMocks();
  await browser?.close();
});

async function mockedPage() {
  browser = await chromium.launch({ executablePath: options.chromiumPath });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await page.route("**/*", (route) => route.request().url().includes("kanumber=KA-01986")
    ? route.fulfill({ contentType: "text/html", body: fixture })
    : route.abort());
  return page;
}

const problem: ProblemRequest = {
  problemDetail: "Parking Permit Improper Use",
  observedDatetime: new Date("2025-11-03T11:51:00-0500"),
  description: "Parked in no standing zone",
  address: "382 Bridge St",
  imagePaths: [],
};

test(
  "submitServiceRequest submits illegal parking complaint",
  async () => {
    options.noSubmit = false;
    const page = await mockedPage();
    const srNumber = await submitServiceRequest(page, problem, vi.fn());
    assert.ok(srNumber, "Service request number should be returned");
    assert.equal(srNumber, "311-12345678");
    assert.equal(vi.mocked(solveCaptcha).mock.calls[0]?.[0], "mock-key");
  },
  10000,
);

test("uploads attachments before reporting a mocked request as confirmed", async () => {
  options.noSubmit = false;
  const page = await mockedPage();
  const result = await submitServiceRequest(page, { ...problem, imagePaths: ["package.json"] }, vi.fn());
  assert.equal(result, "311-12345678");
});

test("dry run stops at Review even when Continue would create a report", async () => {
  options.noSubmit = true;
  const page = await mockedPage();
  const log = vi.fn();
  assert.equal(await submitServiceRequest(page, { ...problem, imagePaths: ["photo.jpg"] }, log), null);
  assert.equal(await page.getByRole("button", { name: "Continue" }).isVisible(), true);
  assert.equal(await page.evaluate(() => "submitClicked" in window), false);
  assert.equal(vi.mocked(solveCaptcha).mock.calls.length, 0);
  assert.match(log.mock.lastCall?.[0], /stopped before creating/);
});

test("does not select an address that does not match the report", async () => {
  const page = await mockedPage();
  await assert.rejects(submitServiceRequest(page, { ...problem, address: "400 Bridge St" }, vi.fn()), /one matching address/);
  assert.equal(await page.evaluate(() => "submitClicked" in window), false);
});

test("accepts an NYC311 suggestion for a Maps.co street address and borough", async () => {
  const previousApiKey = options.mapscoApiKey;
  options.mapscoApiKey = "mock-key";
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    address: { house_number: "382", road: "Bridge St", suburb: "Brooklyn" },
  }));
  try {
    const address = await reverseGeocodeMapsco(40.69, -73.99);
    assert.equal(address, "382 Bridge St, Brooklyn");
    const page = await mockedPage();
    assert.equal(await submitServiceRequest(page, { ...problem, address }, vi.fn()), null);
    assert.equal(await page.getByRole("button", { name: "Complete and Submit" }).isVisible(), true);
  } finally {
    fetch.mockRestore();
    options.mapscoApiKey = previousApiKey;
  }
});
