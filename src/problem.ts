import type { Locator, Page } from "playwright";
import options from "./options.js";
import { solveCaptcha } from "./captcha.js";

export interface ProblemRequest {
  problemDetail: string;
  observedDatetime: Date;
  description: string;
  address: string;
  imagePaths: string[];
}

const ILLEGAL_PARKING_LANDING_URL = "https://portal.311.nyc.gov/article/?kanumber=KA-01986";
export const PORTAL_TIME_ZONE = "America/New_York";

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: PORTAL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: true,
});
const monthFormat = new Intl.DateTimeFormat("en-US", { timeZone: PORTAL_TIME_ZONE, month: "short" });

async function chooseOption(container: Locator, name: string) {
  const dropdown = container.getByRole("combobox");
  await dropdown.click();
  await dropdown.getByRole("option", { name, exact: true }).click();
}

async function setObservedDatetime(page: Page, date: Date) {
  const parts = Object.fromEntries(dateFormat.formatToParts(date).map(({ type, value }) => [type, value]));
  const { year, month, day, hour, minute, dayPeriod } = parts;
  const input = page.locator("#n311_datetimeobserved_datepicker input[type=text]");
  await input.click();
  const menu = page.locator(".dp__menu");
  const yearOverlay = menu.getByRole("button", { name: "Open years overlay" });
  const monthOverlay = menu.getByRole("button", { name: "Open months overlay" });
  const overlayCells = menu.locator(".dp__overlay_cell");
  if ((await yearOverlay.innerText()) !== year) {
    await yearOverlay.click();
    await overlayCells.getByText(year!, { exact: true }).click();
  }
  const monthName = monthFormat.format(date);
  if ((await monthOverlay.innerText()) !== monthName) {
    await monthOverlay.click();
    await overlayCells.getByText(monthName, { exact: true }).click();
  }
  await menu.locator(".dp__cell_inner:not(.dp__cell_offset)").getByText(String(Number(day)), { exact: true }).click();
  await menu.getByRole("button", { name: "Open time picker" }).click();
  const switchPeriod = menu.getByRole("button", { name: "Switch AM/PM mode" });
  if ((await switchPeriod.innerText()) !== dayPeriod) await switchPeriod.click();
  await menu.getByRole("button", { name: "Open hours overlay" }).click();
  await overlayCells.getByText(hour === "12" ? "00" : hour!, { exact: true }).click();
  await menu.getByRole("button", { name: "Open minutes overlay" }).click();
  const minutes = Number(minute);
  await overlayCells.getByText(String(minutes - minutes % 5).padStart(2, "0"), { exact: true }).click();
  for (let i = 0; i < minutes % 5; i++) {
    await menu.getByRole("button", { name: "Increment minutes" }).click();
  }
  await menu.getByText("Select", { exact: true }).click();
  if ((await input.inputValue()) !== `${month}/${day}/${year}, ${hour}:${minute} ${dayPeriod}`) {
    throw new Error("NYC311 did not retain the requested observation date and time");
  }
}

function normalizeAddress(value: string): string {
  const normalized = value.toUpperCase().replace(/\./g, "")
    .replace(/\b(ST|AVE|PL|RD|BLVD|DR|LN|CT|PKWY|TER)\b/g, (type) => ({
      ST: "STREET", AVE: "AVENUE", PL: "PLACE", RD: "ROAD", BLVD: "BOULEVARD",
      DR: "DRIVE", LN: "LANE", CT: "COURT", PKWY: "PARKWAY", TER: "TERRACE",
    }[type]!))
    .replace(/\s*(?:&|\bAND\b)\s*/g, " AND ")
    .replace(/\s+/g, " ").trim();
  const [street, ...region] = normalized.split(/\s*,\s*/);
  return [street!.split(" AND ").sort().join(" AND "), ...region].join(", ");
}

async function selectAddress(page: Page, address: string) {
  await chooseOption(page.locator("#n311_locationtypeid"), "Street/Sidewalk");
  await page.locator("#SelectAddressWhere").click();
  const search = page.locator("#address-search-box-input");
  await search.fill(address);
  await search.press("End");
  const suggestions = page.locator(".vue-address-search-results-item");
  await suggestions.first().waitFor();
  const requested = normalizeAddress(address);
  const matches = (await suggestions.allTextContents()).filter((text) => {
    const suggestion = normalizeAddress(text);
    return suggestion === requested || (!requested.includes(",") && suggestion.split(", ")[0] === requested);
  });
  if (matches.length !== 1) throw new Error("NYC311 did not return one matching address");
  await suggestions.filter({ hasText: new RegExp(`^\\s*${matches[0]!.trim().replace(/[.*+?^$${}()|[\]\\]/g, "\\$&")}\\s*$`) }).click();
  await page.getByRole("button", { name: "Select Address", exact: true }).click();
}

type PortalCaptcha = {
  sitekey: string;
  callback: (token: string) => void;
};

type CaptchaWindow = Window & {
  grecaptcha?: { render: (element: HTMLElement, config: PortalCaptcha) => number };
  recaptchaReady?: () => void;
  pimblCaptcha?: PortalCaptcha;
};

async function observeReviewCaptcha(page: Page) {
  await page.evaluate(() => {
    const portal = window as CaptchaWindow;
    function observeRender() {
      const widget = portal.grecaptcha;
      if (!widget) return;
      const render = widget.render.bind(widget);
      widget.render = (element, config) => {
        portal.pimblCaptcha = config;
        return render(element, config);
      };
    }
    if (portal.grecaptcha?.render) {
      observeRender();
    } else {
      Object.defineProperty(portal, "recaptchaReady", {
        configurable: true,
        set(callback: () => void) {
          Object.defineProperty(portal, "recaptchaReady", {
            configurable: true,
            value: () => { observeRender(); callback(); },
          });
        },
      });
    }
  });
}

export async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto(ILLEGAL_PARKING_LANDING_URL);
  await page.getByRole("link", { name: "Sign In" }).click();
  await page.locator("#logonIdentifier").fill(email);
  await page.locator("#password").fill(password);
  await page.locator("#next").click();
}

export async function submitServiceRequest(
  page: Page, req: ProblemRequest, logWithId: typeof console.info, setStep: (step: string) => void = () => {},
): Promise<string | null> {
  const step = (name: string) => { setStep(name); logWithId(name); };
  if (req.imagePaths.length > 3) throw new Error("At most 3 images may be submitted");

  if (options.noSubmit) {
    await page.route("**/*", (route) =>
      ["GET", "HEAD"].includes(route.request().method()) ? route.fallback() : route.abort());
    await page.routeWebSocket("**/*", (socket) => socket.close());
  }
  step("Open NYC311 illegal-parking form");
  await page.goto(ILLEGAL_PARKING_LANDING_URL, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Report Illegally Parked Vehicles" }).click();
  await page.getByText("Report illegal parking.", { exact: true }).first().click();

  step("What: fill incident details");
  await chooseOption(page.locator("#n311_problemdetailid"), req.problemDetail);
  await setObservedDatetime(page, req.observedDatetime);
  await page.getByLabel("Description", { exact: true }).fill(req.description);
  await page.getByRole("button", { name: "Next", exact: true }).click();

  step("Where: match the reported address");
  await selectAddress(page, req.address);
  await page.getByRole("button", { name: "Next", exact: true }).click();

  step("Who: select anonymous reporting");
  await page.locator('input[type="radio"][name="n311_portalsubmitanonymous"][value="true"]').check();
  if (!options.noSubmit) await observeReviewCaptcha(page);
  await page.getByRole("button", { name: "Next", exact: true }).click();

  step("Review: confirm report and attachment choice");
  const confirmation = page.locator("#app").getByRole("button", { name: "Complete and Submit", exact: true });
  await confirmation.waitFor();
  if (req.imagePaths.length) {
    await page.locator('#app input[type="radio"][value="YES"]').check();
  }
  const submit = req.imagePaths.length
    ? page.locator("#app").getByRole("button", { name: "Continue", exact: true })
    : confirmation;
  await submit.waitFor();
  if (options.noSubmit) {
    logWithId("Dry run reached NYC311 Review; stopped before creating a service request");
    return null;
  }

  step("Submit: complete NYC311 verification");
  const widget = await page.waitForFunction(() => (window as CaptchaWindow).pimblCaptcha?.sitekey);
  const siteKey = await widget.jsonValue();
  if (!siteKey) throw new Error("Could not find NYC311 reCAPTCHA site key");
  const token = await solveCaptcha(siteKey, page.url(), options.twoCaptchaApiKey);
  await page.evaluate((value) => (window as CaptchaWindow).pimblCaptcha!.callback(value), token);

  step("Submit: create the NYC311 service request");
  await submit.click();
  if (req.imagePaths.length) {
    step("Submit: upload attachments");
    for (const image of req.imagePaths) {
      await page.getByRole("button", { name: "Add Attachment", exact: true }).click();
      await page.locator(".modal-dialog input[type=file]").setInputFiles(image);
      await page.locator(".modal-dialog").getByRole("button", { name: "Add Attachment", exact: true }).click();
      await page.locator(".modal-dialog").waitFor({ state: "hidden" });
    }
    await page.getByRole("button", { name: "Complete and Submit", exact: true }).click();
  }
  step("Confirmation: read 311 service request number");
  const srNumber = (await page.getByLabel("SR Number", { exact: true }).inputValue()).trim();
  if (!srNumber) throw new Error("NYC311 confirmation did not contain a service request number");
  return srNumber;
}
