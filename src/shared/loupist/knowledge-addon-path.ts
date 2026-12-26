export function knowledgeAddonPath(platform: string, arch: string): string {
  return `.cache/knowledge/${platform}-${arch}/knowledge.node`
}
