export function matchCommands(commands, query) {
  const match = query.trim().toLocaleLowerCase();
  if (!match) return commands;
  const terms = match.split(/\s+/);
  return commands.flatMap(command => {
    const title = command.title.toLocaleLowerCase();
    const keywords = command.keywords?.toLocaleLowerCase() || '';
    if (!terms.every(term => title.includes(term) || keywords.includes(term))) return [];
    const gain = title === match ? 30 : title.startsWith(match) ? 20 : title.includes(match) ? 10 : 0;
    const score = gain + terms.filter(term => title.includes(term)).length;
    return [{ command, score }];
  }).sort((a, b) => b.score - a.score).map(match => match.command);
}
