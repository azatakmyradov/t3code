import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { providerTextColor } from "./ProviderInstanceIcon";

it.each(["constructor", "toString", "unknown-driver"])(
  "uses the default label color for the unknown driver %s",
  (driver) => {
    expect(providerTextColor(ProviderDriverKind.make(driver))).toEqual({});
  },
);
