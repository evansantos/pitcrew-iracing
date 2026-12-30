import guardCarIdxSlot from "./rules/guard-car-idx-slot.js";
import noWebStrategyMath from "./rules/no-web-strategy-math.js";
import requireWireParse from "./rules/require-wire-parse.js";

const plugin = {
  meta: {
    name: "eslint-plugin-pitcrew",
    version: "0.0.0",
  },
  rules: {
    "guard-car-idx-slot": guardCarIdxSlot,
    "no-web-strategy-math": noWebStrategyMath,
    "require-wire-parse": requireWireParse,
  },
};

export default plugin;
