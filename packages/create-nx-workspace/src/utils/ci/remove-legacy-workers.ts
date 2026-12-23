import { isMap, parseDocument } from 'yaml';

export function removeLegacyWorkers(pipeline: string): string {
  const doc = parseDocument(pipeline);
  const templates = doc.get('worker-templates');
  const jobs = doc.get('jobs');
  if (
    doc.errors.length ||
    !isMap(templates) ||
    templates.items.length !== 1 ||
    !isMap(jobs) ||
    jobs.items.length !== 1 ||
    doc.getIn(['jobs', 'main', 'workers']) !== 'default' ||
    doc.getIn(['worker-templates', 'default', 'workers']) !==
      '3 linux-medium-js'
  ) {
    return pipeline;
  }
  doc.delete('worker-templates');
  doc.deleteIn(['jobs', 'main', 'workers']);
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}
