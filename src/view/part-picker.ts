/** Library picker: search box, part menu and hidden select. Reports picks, the modal acts on them */
import type { Component } from "../model/footprint.js";
import { mountingHint, mountingOf } from "../model/part-mounting.js";
import { socketAction } from "./socket-action.js";
import {
  BLOCKED,
  BLOCKED_SHOWN,
  GROUP_OF,
  OFFERED,
  PART_BY_ID,
  PART_GROUPS,
  matches,
  paletteCount,
  partLabel,
} from "./electronics-palette.js";

/** What the picker needs from the editor */
export interface PickerHost {
  /** Armed library part, undefined when another tool is armed */
  armed(): Component | undefined;
  /** Whether the part is placed with its socket (#36) */
  withSocket(): boolean;
  /** Arm a palette part, alone or with its socket */
  arm(id: string, withSocket: boolean): void;
}

export class PartPicker {
  /** Library picker, one control for the whole library */
  private readonly select: HTMLSelectElement;
  /** Picker search, needed with this many footprints */
  private readonly search: HTMLInputElement;
  /** How much of the library the picker shows, and how much it never can */
  private readonly count: HTMLElement;
  /** Opens the library menu and shows the armed part */
  private readonly trigger: HTMLButtonElement;
  /** Library menu, shelves open one at a time */
  private readonly menu: HTMLElement;
  /** Shelves the user opened, closed by default, see fillMenu */
  private readonly openShelves = new Set<string>();
  private menuOpen = false;
  /** Set by clicks inside the menu so the document close handler ignores them. Test DOM has no bubbling */
  private menuClickGuard = false;

  constructor(root: HTMLElement, private readonly host: PickerHost) {
    this.select = root.querySelector(".el-part")!;
    this.search = root.querySelector(".el-part-search")!;
    this.count = root.querySelector(".el-part-count")!;
    this.trigger = root.querySelector(".el-part-trigger")!;
    this.menu = root.querySelector(".el-part-menu")!;
    this.trigger.addEventListener("click", () => this.toggle());
    // click elsewhere closes the menu, the guard flags clicks on the menu itself
    document.addEventListener("click", () => {
      if (this.menuClickGuard) this.menuClickGuard = false;
      else if (this.menuOpen) this.setOpen(false);
    });
    this.fill();
    // set value explicitly so it names a real part from the start
    this.select.value = OFFERED[0]?.id ?? "";
    // picking a part arms its tool, a plain click re-arms it too
    this.select.addEventListener("change", () => this.armPicked());
    this.select.addEventListener("click", () => this.armPicked());
    // typing filters only, it never arms a tool
    for (const ev of ["input", "search"]) {
      this.search.addEventListener(ev, () => {
        // typing opens the menu and the matching shelves, see fillMenu
        this.fill();
        if (this.search.value.trim()) this.setOpen(true);
      });
    }
    this.search.addEventListener("click", () => (this.menuClickGuard = true));
    // search box is the combobox (#64): Down enters the list, Escape closes it
    this.search.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.setOpen(true);
        this.firstRow()?.focus?.();
      } else if (e.key === "Escape" && this.menuOpen) {
        this.setOpen(false);
      }
    });
  }

  /** First focusable item in the open list: a part row, or a shelf when all are shut */
  private firstRow(): HTMLElement | undefined {
    const shown = (el: HTMLElement): boolean => (el.getClientRects?.().length ?? 1) > 0;
    const rows = Array.from(this.menu.querySelectorAll<HTMLElement>(".el-part-row"));
    return rows.find((r) => r.tagName.toUpperCase() === "BUTTON" && shown(r))
      ?? Array.from(this.menu.querySelectorAll<HTMLElement>(".el-part-shelf-head")).find(shown);
  }

  /** Library menu is open */
  get open(): boolean {
    return this.menuOpen;
  }

  /** Mark the picker active and show the armed part, if any */
  sync(part: { id: string } | null): void {
    this.select.classList.toggle("is-active", part !== null);
    this.trigger.classList.toggle("is-active", part !== null);
    if (part) this.select.value = part.id;
  }

  /** Arm the picked part, ignoring disabled rows for parts that cannot be placed */
  private armPicked(withSocket = false): void {
    const id = this.select.value;
    if (PART_BY_ID.has(id)) this.host.arm(id, withSocket);
  }

  /**
   * Rebuild the picker from the search box. Unplaceable parts are listed greyed out only while searching.
   * The armed part always stays listed so the view matches what the next click places.
   */
  fill(): void {
    const terms = this.search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const armed = this.host.armed();
    const shown = OFFERED.filter((c) => c === armed || matches(c, terms));
    const blocked = terms.length ? BLOCKED.filter((b) => matches(b.component, terms)) : [];

    this.select.innerHTML = "";
    for (const { label } of PART_GROUPS) {
      const on = shown.filter((c) => GROUP_OF.get(c.id) === label);
      if (on.length === 0) continue;
      const group = this.addGroup(label);
      for (const c of on) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = partLabel(c);
        group.appendChild(opt);
      }
    }
    if (shown.length === 0) this.addGroup("No part matches").disabled = true;
    if (blocked.length > 0) {
      const group = this.addGroup("In the library, but not in series on a rail");
      group.disabled = true;
      for (const b of blocked.slice(0, BLOCKED_SHOWN)) {
        const opt = document.createElement("option");
        opt.disabled = true;
        opt.textContent = `${b.component.id} — ${b.why}`;
        group.appendChild(opt);
      }
      if (blocked.length > BLOCKED_SHOWN) {
        const more = document.createElement("option");
        more.disabled = true;
        more.textContent = `…and ${blocked.length - BLOCKED_SHOWN} more`;
        group.appendChild(more);
      }
    }
    // a rebuilt select loses its selection, so set it again
    if (armed) this.select.value = armed.id;
    this.fillMenu(shown, blocked, terms.length > 0, armed);
    this.count.textContent = paletteCount(terms.length > 0, shown.length, blocked.length);
  }

  /**
   * Build the library menu, one collapsible shelf per group. The hidden select still holds the value.
   * Open shelves: every shelf with a hit while searching, else the user's plus the armed part's.
   */
  private fillMenu(
    shown: Component[], blocked: { component: Component; why: string }[], searching: boolean,
    armed: Component | undefined,
  ): void {
    this.menu.innerHTML = "";
    this.trigger.textContent = armed ? partLabel(armed) + (this.host.withSocket() ? " + socket" : "") : "Pick a part…";
    this.trigger.classList.toggle("is-empty", !armed);

    for (const { label } of PART_GROUPS) {
      const on = shown.filter((c) => GROUP_OF.get(c.id) === label);
      if (on.length === 0) continue;
      const holdsArmed = armed !== undefined && on.includes(armed);
      const open = searching || this.openShelves.has(label) || holdsArmed;
      const body = this.addShelf(label, on.length, open);
      for (const c of on) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "el-part-row";
        row.dataset.id = c.id;
        row.textContent = partLabel(c);
        // Issue #36: which header or socket the part needs, or that it needs none.
        const mount = row.appendChild(document.createElement("span"));
        mount.className = "el-part-mount";
        mount.textContent = mountingHint(mountingOf(c.id));
        row.setAttribute("role", "option");
        const isArmed = c === armed;
        row.setAttribute("aria-selected", isArmed ? "true" : "false");
        row.classList.toggle("is-armed", isArmed);
        row.addEventListener("click", () => this.choose(c.id, false));
        body.appendChild(row);
        const pair = socketAction(c.id, (id) => this.choose(id, true));
        if (pair) body.appendChild(pair);
      }
    }
    if (shown.length === 0) this.addShelf("No part matches", 0, false, true);
    if (blocked.length > 0) {
      // open by default, shut it would read as "no such part"
      const body = this.addShelf("In the library, but with no terminal to wire", blocked.length, true, true);
      for (const b of blocked.slice(0, BLOCKED_SHOWN)) {
        body.appendChild(this.deadRow(`${b.component.id} — ${b.why}`));
      }
      if (blocked.length > BLOCKED_SHOWN) {
        body.appendChild(this.deadRow(`…and ${blocked.length - BLOCKED_SHOWN} more`));
      }
    }
  }

  /** Add a shelf heading button and return its part box */
  private addShelf(label: string, count: number, open: boolean, dead = false): HTMLElement {
    const shelf = document.createElement("div");
    shelf.className = "el-part-shelf";
    const head = document.createElement("button");
    head.type = "button";
    head.className = "el-part-shelf-head";
    head.textContent = label;
    head.setAttribute("aria-expanded", open ? "true" : "false");
    head.classList.toggle("is-open", open);
    head.disabled = dead;
    if (count > 0) {
      const tally = document.createElement("span");
      tally.className = "el-part-shelf-count";
      tally.textContent = String(count);
      head.appendChild(tally);
    }
    if (!dead) head.addEventListener("click", () => this.toggleShelf(label));
    const body = document.createElement("div");
    body.className = "el-part-shelf-body";
    body.hidden = !open;
    shelf.appendChild(head);
    shelf.appendChild(body);
    this.menu.appendChild(shelf);
    return body;
  }

  /** Disabled row naming a part that cannot be armed and why */
  private deadRow(text: string): HTMLElement {
    const row = document.createElement("div");
    row.className = "el-part-row is-dead";
    row.textContent = text;
    return row;
  }

  /** Toggle a shelf, menu stays open */
  private toggleShelf(label: string): void {
    this.menuClickGuard = true;
    if (this.openShelves.has(label)) this.openShelves.delete(label);
    else this.openShelves.add(label);
    this.fill();
  }

  /** Arm the part on a menu row and close the menu */
  private choose(id: string, withSocket: boolean): void {
    this.menuClickGuard = true;
    this.select.value = id;
    this.armPicked(withSocket);
    this.setOpen(false);
    this.fill();
  }

  /** Pick a part opens the same list and focuses the search box (#64) */
  private toggle(): void {
    this.menuClickGuard = true;
    this.setOpen(!this.menuOpen);
    if (this.menuOpen) this.search.focus?.();
  }

  /** Show or hide the menu and sync the trigger state */
  setOpen(open: boolean): void {
    this.menuOpen = open;
    this.menu.hidden = !open;
    this.trigger.setAttribute("aria-expanded", open ? "true" : "false");
    this.search.setAttribute("aria-expanded", open ? "true" : "false");
    this.trigger.classList.toggle("is-open", open);
    if (open) this.fill();
  }

  /** Append a shelf to the picker and return it */
  private addGroup(label: string): HTMLOptGroupElement {
    const group = document.createElement("optgroup");
    group.setAttribute("label", label);
    this.select.appendChild(group);
    return group;
  }
}
