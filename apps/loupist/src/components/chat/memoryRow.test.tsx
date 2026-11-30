import { render, screen } from "@testing-library/react";
import { Button } from "../ui/button";
import "../../styles/tokens.css";
import "../../styles/chat.css";
import "./memoryRow.css";

/** jsdom leaves `var(--token)` in used values. Follow the token on `:root` to the value that paints. */
function painted(element: Element, property: string) {
  let value = getComputedStyle(element).getPropertyValue(property).trim();
  const root = getComputedStyle(document.documentElement);
  while (value.startsWith("var(") && value.endsWith(")")) {
    const token = value.slice(4, -1).split(",")[0]!.trim();
    const next = root.getPropertyValue(token).trim();
    if (!next || next === value) break;
    value = next;
  }
  return value;
}

it("restores LearnedCard button typography inside a memory row", () => {
  document.documentElement.lang = "en";
  render(<div className="memory-row">
    <button type="button">Receipt</button>
    <div className="learned-card"><Button variant="ghost" size="sm">Forget</Button></div>
  </div>);
  const button = screen.getByRole("button", { name: "Forget" });
  const receipt = screen.getByRole("button", { name: "Receipt" });
  expect(painted(button, "font-size")).toBe("13px");
  expect(painted(button, "font-weight")).toBe("520");
  expect(painted(button, "color")).toBe(painted(document.documentElement, "--gg-color-text-primary"));
  expect(painted(receipt, "font-size")).not.toBe("13px");
  expect(painted(receipt, "color")).not.toBe(painted(button, "color"));
});
