import { attachmentTitle, requestTitle } from "./requestTitle";

it("keeps a supplementary-plane letter and strips U+0085 like the host", () => {
  // 𠮷 is U+20BB7, one Unicode scalar and two UTF-16 units. The boundary has to read the scalar.
  expect(requestTitle("$world𠮷田")).toBe("$world𠮷田");
  expect(requestTitle("$world\u0085\n질문")).toBe("질문");
  expect(requestTitle("\u0085질문")).toBe("질문");
  expect(requestTitle("$world\u0085질문")).toBe("질문");
});

it("strips a leading skill mention from message text and keeps it in a file name", () => {
  expect(requestTitle("$world outlook.pdf")).toBe("outlook.pdf");
  expect(attachmentTitle("$world outlook.pdf")).toBe("$world outlook.pdf");
  expect(attachmentTitle("$deep-research")).toBe("$deep-research");
  const long = `$world-${"a".repeat(50)}`;
  const shortened = attachmentTitle(long);
  expect(shortened.startsWith("$world-")).toBe(true);
  expect(shortened.endsWith("…")).toBe(true);
});

it("names a host-only skill request from the question", () => {
  expect(requestTitle("$triggers\n삼성전자 분석해줘")).toBe("삼성전자 분석해줘");
  expect(requestTitle("$learning\n삼성전자 분석해줘")).toBe("삼성전자 분석해줘");
  expect(requestTitle("$triggers $deep-research\n삼성전자 분석해줘")).toBe("삼성전자 분석해줘");
  expect(requestTitle("$learning $world\nOpen the book")).toBe("Open the book");
  expect(requestTitle("$triggers")).toBe("");
  expect(requestTitle("$learning")).toBe("");
});
