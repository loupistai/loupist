/** Every native case, by the name `run-native-case.sh` takes (README, Writing a case). */
import { answerPrint } from "./answer-print.mjs";
import { claimFeedback } from "./claim-feedback.mjs";
import { composerKeyboard } from "./composer-keyboard.mjs";
import { deepResearchContinue } from "./deep-research-continue.mjs";
import { deepResearchDefaults } from "./deep-research-defaults.mjs";
import { entityFigures } from "./entity-figures.mjs";
import { factsLeftOut } from "./facts-left-out.mjs";
import { learningOff } from "./learning-off.mjs";
import { lensSectionEdit } from "./lens-section-edit.mjs";
import { metCheck } from "./met-check.mjs";
import { programEdit } from "./program-edit.mjs";
import { worldCorrections } from "./world-corrections.mjs";

export const CASES = { "met-check": metCheck, "answer-print": answerPrint, "learning-off": learningOff,
  "facts-left-out": factsLeftOut, "program-edit": programEdit, "deep-research-defaults": deepResearchDefaults,
  "lens-section-edit": lensSectionEdit, "deep-research-continue": deepResearchContinue, "claim-feedback": claimFeedback,
  "entity-figures": entityFigures, "composer-keyboard": composerKeyboard, "world-corrections": worldCorrections };
