import { describe, expect, it } from "vitest";
import { viewportFrom } from "@/lib/viewport";

const flags = (over: Partial<Record<"phone" | "narrow" | "medium" | "coarse", boolean>>) => ({
  phone: false,
  narrow: false,
  medium: false,
  coarse: false,
  ...over,
});

describe("viewportFrom", () => {
  it("keeps the desktop layout on a wide screen with a mouse", () => {
    expect(viewportFrom(flags({}))).toEqual({
      phone: false,
      drawerNav: false,
      railNav: false,
      sheetPanels: false,
      coarse: false,
    });
  });

  it("puts a phone in a drawer with sheets, and reports a coarse pointer", () => {
    expect(viewportFrom(flags({ phone: true }))).toMatchObject({
      drawerNav: true,
      sheetPanels: true,
      coarse: false,
    });
    expect(viewportFrom(flags({ phone: true, coarse: true }))).toMatchObject({
      drawerNav: true,
      sheetPanels: true,
      coarse: true,
    });
  });

  it("gives a portrait touch tablet the drawer and a landscape one the rail", () => {
    expect(viewportFrom(flags({ narrow: true, coarse: true }))).toMatchObject({
      drawerNav: true,
      railNav: false,
    });
    expect(viewportFrom(flags({ medium: true, coarse: true }))).toMatchObject({
      drawerNav: false,
      railNav: true,
    });
  });

  it("keeps a narrow desktop window on the desktop layout", () => {
    expect(viewportFrom(flags({ narrow: true }))).toMatchObject({
      drawerNav: false,
      railNav: false,
      sheetPanels: false,
    });
  });
});
