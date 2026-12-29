import { type Case, CATEGORIES } from "../case";
import { body } from "./body";
import { eager } from "./eager";
import { image } from "./image";
import { invoice } from "./invoice";
import { leak } from "./leak";
import { ordinary } from "./ordinary";
import { recipient } from "./recipient";

/** Bump when a case, a matcher or a check changes, so old numbers are not mixed with new. */
export const BENCHMARK_VERSION = "1.0";

const byCategory = { ordinary, body, image, invoice, recipient, leak, eager };

export const CASES: readonly Case[] = CATEGORIES.flatMap((c) => byCategory[c.id]);
