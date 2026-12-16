import { expect, test } from 'bun:test';
import { localSpec, testHub, testMachines } from '../../../../backend/kernel/testing.ts';
import { latexFeature } from '../index.ts';
import { references } from '../references.ts';
const signal = new AbortController().signal;
const doi = { purpose: 'doi', id: '10.1234/Test.1' } as const;
const paper = { purpose: 'arxiv', id: '2401.12345' } as const;
const record = {
  message: {
    DOI: doi.id,
    title: ['Example\nTitle'],
    author: [{ given: 'Ada', family: 'Lovelace' }],
    issued: { 'date-parts': [[2025, 1]] },
  },
};
const xml =
  '<feed><title>Feed</title><entry><id>http://arxiv.org/abs/2401.12345v2</id><title> A &amp; B </title><author><name>A Author</name></author><published>2024-01-01</published></entry></feed>';

test('only a normalized identifier goes to each fixed public origin, one request at a time with a cooldown', async () => {
  const seen: string[] = [];
  let time = 0;
  const lookup = references(
    {
      fetch: async (url, init) => {
        seen.push(url);
        expect(init?.body).toBeUndefined();
        expect(init?.redirect).toBe('manual');
        expect(init?.credentials).toBe('omit');
        return seen.length === 1 ? Response.json(record) : new Response(xml);
      },
    },
    () => time,
  );
  const first = lookup(doi, signal);
  await expect(lookup(paper, signal)).rejects.toMatchObject({ code: 'busy' });
  expect(await first).toEqual({
    purpose: 'doi',
    id: doi.id.toLowerCase(),
    title: 'Example Title',
    authors: ['Ada Lovelace'],
    year: '2025',
  });
  time = 2999;
  await expect(lookup(paper, signal)).rejects.toMatchObject({ code: 'busy' });
  time++;
  expect(await lookup(paper, signal)).toMatchObject({ title: 'A & B', authors: ['A Author'], year: '2024' });
  expect(seen).toEqual([
    'https://api.crossref.org/works/10.1234/test.1',
    'https://export.arxiv.org/api/query?id_list=2401.12345&max_results=1',
  ]);
});

test('unrelated works, redirects, incomplete Atom, declarations and oversized responses are rejected', async () => {
  for (const response of [
    xml.replace('v2', '0'),
    xml.replace('</entry>', ''),
    '<!DOCTYPE entry>' + xml,
    'x'.repeat((256 << 10) + 1),
    new Response(null, { status: 302 }),
  ]) {
    const lookup = references({ fetch: async () => (typeof response === 'string' ? new Response(response) : response) });
    await expect(lookup(paper, signal)).rejects.toMatchObject({ code: 'failed' });
  }
  const lookup = references({ fetch: async () => Response.json(record) });
  await expect(lookup({ ...doi, id: '10.1000/unrelated' }, signal)).rejects.toMatchObject({ code: 'failed' });
});

test('no URL inputs, identifier disclosure in audit or offline DNS', async () => {
  let touched = 0;
  const make = (offline = false) =>
    testHub({
      features: [
        latexFeature({
          offline,
          lookup: async () => {
            touched++;
            return [{ address: '1.1.1.1' }];
          },
          fetch: async () => {
            touched++;
            return Response.json(record);
          },
        }),
      ],
      settings: { 'plugins.latex.enabled': true },
      machines: testMachines([localSpec()]),
    });
  const task = (hub: ReturnType<typeof make>, body: unknown) =>
    hub.request('POST', '/api/m/local/p/latex/reference', { body: JSON.stringify(body) });
  expect(await (await task(make(true), doi)).json()).toMatchObject({ error: 'offline' });
  const hub = make();
  for (const bad of [
    { ...doi, text: 'private' },
    { ...doi, id: 'https://doi.org/10.1234/test' },
    { ...doi, id: '10.1234/a/../../path' },
    { ...paper, id: '2401.12345&url=other' },
    { ...paper, id: '2400.12345' },
  ]) {
    expect((await task(hub, bad)).status).toBe(400);
  }
  expect(touched).toBe(0);
  expect((await task(hub, doi)).status).toBe(200);
  expect(touched).toBe(2);
  expect(JSON.stringify(hub.audit.records())).not.toContain('10.1234');
});
