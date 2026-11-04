/**
 * Tutorials page at #/tutorials with usage and walkthrough tabs. Usage clips loop while on screen,
 * walkthroughs play only when asked. Paths are relative so the app works from file://.
 */
import { el } from "./dom.js";
import { HOME, currentRoute, goToRoute, onRouteChange } from "./route.js";
import { TUTORIAL_SECTIONS, WALKTHROUGHS, type Tutorial } from "./tutorials-catalog.js";
import { enterFocusScope } from "./dialog-focus.js";

/** Route for this page, #/tutorials */
const ROUTE = "tutorials";

/** Where the clips and their poster frames live, relative to the document. */
const MEDIA = "tutorials/";

/** Where the walkthroughs live, apart from the short clips. */
const WALK_MEDIA = "tutorials/walkthroughs/";

type Tab = "usage" | "walkthroughs";

export class TutorialsPage {
  private readonly trigger: HTMLButtonElement;
  /** Undoes {@link enterFocusScope}: set while open, so closing gives focus back to what opened it. */
  private leaveFocus: (() => void) | null = null;
  private readonly overlay: HTMLElement;
  private readonly search: HTMLInputElement;
  /** Each card with its search text, built once */
  private readonly cards: { node: HTMLElement; haystack: string; section: HTMLElement; tab: Tab }[] = [];
  private readonly sections: HTMLElement[] = [];
  private readonly panels: Record<Tab, HTMLElement>;
  private readonly tabButtons: Record<Tab, HTMLButtonElement>;
  private tab: Tab = "usage";
  /** Walkthroughs: played on request, stopped when the page or tab is left */
  private readonly walkVideos: HTMLVideoElement[] = [];
  private readonly tally: HTMLElement;
  /** All clips in card order, driven by autoplay */
  private readonly videos: HTMLVideoElement[] = [];
  private observer: IntersectionObserver | null = null;

  constructor() {
    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "sim-trigger tut-nav";
    this.trigger.textContent = "Tutorials";
    this.trigger.title = "short screen recordings of every part of kiri";
    this.trigger.addEventListener("click", () => this.open());

    this.overlay = el("div", "tut-page");
    this.overlay.hidden = true;
    this.overlay.setAttribute("role", "region");
    this.overlay.setAttribute("aria-label", "Tutorials");

    const inner = el("div", "tut-page-inner");
    const header = el("header", "tut-page-header");
    const back = el("button", "el-back tut-back") as HTMLButtonElement;
    back.type = "button";
    back.textContent = "← Model";
    back.setAttribute("aria-label", "Back to the model");
    back.addEventListener("click", () => this.goBack());
    const title = el("span", "el-page-title");
    title.textContent = "kiri Tutorials";
    this.search = document.createElement("input");
    this.search.type = "search";
    this.search.className = "tut-search";
    this.search.placeholder = "filter tutorials";
    this.search.setAttribute("aria-label", "Filter tutorials");
    this.search.addEventListener("input", () => this.applyFilter());
    this.tally = el("span", "tut-tally");
    this.tally.setAttribute("aria-live", "polite");
    const tabs = el("span", "el-seg tut-tabs");
    tabs.setAttribute("role", "tablist");
    const tabButton = (name: Tab, label: string): HTMLButtonElement => {
      const b = el("button", "tut-tab") as HTMLButtonElement;
      b.type = "button";
      b.dataset.tab = name;
      b.textContent = label;
      b.setAttribute("role", "tab");
      b.addEventListener("click", () => this.selectTab(name));
      tabs.append(b);
      return b;
    };
    this.tabButtons = { usage: tabButton("usage", "usage"), walkthroughs: tabButton("walkthroughs", "walkthroughs") };
    header.append(back, title, tabs, this.search, this.tally);

    const body = el("div", "tut-body tut-usage");
    for (const section of TUTORIAL_SECTIONS) {
      const node = el("section", "tut-section");
      const h = el("h2", "tut-section-title");
      h.textContent = section.title;
      const intro = el("p", "tut-section-intro");
      intro.textContent = section.intro;
      const grid = el("div", "tut-grid");
      for (const item of section.items) {
        const card = this.buildCard(item);
        grid.append(card);
        this.cards.push({
          node: card,
          haystack: `${item.title} ${item.blurb}`.toLowerCase(),
          section: node,
          tab: "usage",
        });
      }
      node.append(h, intro, grid);
      body.append(node);
      this.sections.push(node);
    }

    const walk = el("div", "tut-body tut-walkthroughs");
    const walkSection = el("section", "tut-section");
    const walkGrid = el("div", "tut-grid tut-walk-grid");
    for (const item of WALKTHROUGHS) {
      const card = this.buildCard(item, true);
      walkGrid.append(card);
      this.cards.push({
        node: card,
        haystack: `${item.title} ${item.blurb}`.toLowerCase(),
        section: walkSection,
        tab: "walkthroughs",
      });
    }
    walkSection.append(walkGrid);
    walk.append(walkSection);
    this.sections.push(walkSection);
    this.panels = { usage: body, walkthroughs: walk };

    inner.append(header, body, walk);
    this.overlay.append(inner);

    const appRoot = document.querySelector("#app");
    if (appRoot && typeof (appRoot as HTMLElement).insertAdjacentElement === "function") {
      (appRoot as HTMLElement).insertAdjacentElement("afterend", this.overlay);
    } else {
      document.body?.appendChild(this.overlay);
    }

    this.selectTab("usage");
    this.watchVisibility();
    onRouteChange((route) => this.syncRoute(route));
    if (currentRoute() === ROUTE) this.show();
  }

  /** One card: heading, the clip behind its poster, and the sentence under it. */
  private buildCard(item: Tutorial, walkthrough = false): HTMLElement {
    const card = el("article", walkthrough ? "tut-card tut-walk-card" : "tut-card");
    const head = el("div", "tut-card-head");
    const h = el("h3", "tut-card-title");
    h.textContent = item.title;
    head.append(h);

    const video = document.createElement("video");
    video.className = "tut-video";
    const dir = walkthrough ? WALK_MEDIA : MEDIA;
    video.src = `${dir}${item.slug}.mp4`;
    video.poster = `${dir}${item.slug}.jpg`;
    video.controls = true;
    // clips are silent, muted and looped. Walkthroughs play once, on request, with sound
    video.loop = !walkthrough;
    video.muted = !walkthrough;
    video.playsInline = true;
    video.preload = "none";
    video.setAttribute("aria-label", item.title);
    (walkthrough ? this.walkVideos : this.videos).push(video);

    const blurb = el("p", "tut-card-blurb");
    blurb.textContent = item.blurb;
    card.append(head, video, blurb);
    return card;
  }

  /** Start a clip, swallowing a rejected play() so the poster stays up */
  private static play(video: HTMLVideoElement): void {
    if (typeof video.play !== "function") return;
    const started = video.play() as unknown;
    if (started && typeof (started as Promise<void>).catch === "function") {
      (started as Promise<void>).catch(() => {});
    }
  }

  private static pause(video: HTMLVideoElement): void {
    if (typeof video.pause === "function" && !video.paused) video.pause();
  }

  /** Play only on-screen clips. No-op without IntersectionObserver */
  private watchVisibility(): void {
    const Observer = (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
      .IntersectionObserver;
    if (typeof Observer !== "function") return;
    this.observer = new Observer(
      (entries) => {
        // A page on its way out, or a tab not shown, must not restart anything.
        if (this.overlay.hidden || this.tab !== "usage") return;
        for (const entry of entries) {
          const video = entry.target as HTMLVideoElement;
          if (entry.isIntersecting) TutorialsPage.play(video);
          else TutorialsPage.pause(video);
        }
      },
      // play at 25% visible, the margin starts the next row just before it arrives
      { threshold: 0.25, rootMargin: "100px 0px" },
    );
    for (const video of this.videos) this.observer.observe(video);
  }

  /** Stop every clip, as when leaving the page */
  private pauseAll(): void {
    for (const video of [...this.videos, ...this.walkVideos]) TutorialsPage.pause(video);
  }

  /** Show one tab's panel, stop what the other was playing, and recount for the filter. */
  private selectTab(tab: Tab): void {
    this.tab = tab;
    for (const name of ["usage", "walkthroughs"] as const) {
      this.panels[name].hidden = name !== tab;
      this.tabButtons[name].classList.toggle("is-active", name === tab);
      this.tabButtons[name].setAttribute("aria-selected", String(name === tab));
    }
    if (tab === "usage") {
      for (const video of this.walkVideos) TutorialsPage.pause(video);
      if (!this.observer && !this.overlay.hidden) for (const video of this.videos) TutorialsPage.play(video);
    } else {
      for (const video of this.videos) TutorialsPage.pause(video);
    }
    this.applyFilter();
  }

  /** Show only the cards matching the filter box, and hide a section left with nothing in it. */
  private applyFilter(): void {
    const needle = this.search.value.trim().toLowerCase();
    const shown = new Set<HTMLElement>();
    let count = 0;
    let total = 0;
    for (const card of this.cards) {
      const hit = needle === "" || card.haystack.includes(needle);
      card.node.hidden = !hit;
      if (hit) shown.add(card.section);
      if (card.tab !== this.tab) continue;
      total++;
      if (hit) count++;
    }
    for (const section of this.sections) section.hidden = !shown.has(section);
    // the observer won't report a hidden card, so stop filtered-out clips here
    for (const card of this.cards) {
      if (!card.node.hidden) continue;
      const video = card.node.querySelector("video");
      if (video) TutorialsPage.pause(video as HTMLVideoElement);
    }
    const noun = this.tab === "usage" ? "tutorials" : "walkthroughs";
    this.tally.textContent = needle === "" ? `${count} ${noun}` : `${count} of ${total}`;
  }

  /** Show or hide the page to match the route */
  private syncRoute(route: string): void {
    if (route === ROUTE) this.show();
    else this.hide();
  }

  private show(): void {
    this.overlay.hidden = false;
    document.body?.classList.add("is-tutorials");
    this.trigger.classList.add("is-active");
    this.leaveFocus ??= enterFocusScope(this.overlay, this.trigger);
    // without an observer, every clip plays while the page is up
    if (!this.observer && this.tab === "usage") for (const video of this.videos) TutorialsPage.play(video);
  }

  /** Leaving the page stops whatever was playing */
  private hide(): void {
    if (this.overlay.hidden) return;
    this.overlay.hidden = true;
    document.body?.classList.remove("is-tutorials");
    this.trigger.classList.remove("is-active");
    this.leaveFocus?.();
    this.leaveFocus = null;
    this.pauseAll();
  }

  private goBack(): void {
    goToRoute(HOME);
    this.hide();
  }

  // ---- public lifecycle (mirrors SimModal / ElectronicsModal) ---------------

  mountTrigger(container: HTMLElement): void {
    container.appendChild(this.trigger);
  }

  /** Go to the tutorials page. URL first, so Back works */
  open(): void {
    goToRoute(ROUTE);
    this.show();
  }

  close(): void {
    this.goBack();
  }
}
