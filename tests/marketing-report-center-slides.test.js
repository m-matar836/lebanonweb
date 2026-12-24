/**
 * Unit tests: report-center marketing slides path aligned with executive mechanism.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const code = fs.readFileSync(path.join(root, 'Code.gs'), 'utf8');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const page = fs.readFileSync(path.join(root, 'page-report-center.js'), 'utf8');

test('marketingAddRect_ uses getBorder not getLine (executive-compatible)', () => {
  const start = code.indexOf('function marketingAddRect_');
  assert.ok(start >= 0, 'marketingAddRect_ must exist');
  const end = code.indexOf('\nfunction ', start + 10);
  const body = code.slice(start, end);
  assert.ok(body.includes('getBorder'), 'must use getBorder');
  assert.ok(!/getLine\s*\(/.test(body), 'must not call getLine()');
});

test('generateMarketingPptx_ returns executive-like response fields', () => {
  const start = code.indexOf('function generateMarketingPptx_');
  assert.ok(start >= 0);
  const end = code.indexOf('\nfunction execSlideTheme_', start);
  const body = code.slice(start, end > start ? end : start + 4000);
  assert.ok(body.includes('presentationUrl') || body.includes('presentationId'), 'must expose presentation identity');
  assert.ok(body.includes('docs.google.com/presentation'), 'must return Google Slides URL');
  assert.ok(body.includes('execSlidesExportPptx_'), 'must reuse executive PPTX export helper');
  assert.ok(body.includes("status: 'success'") || body.includes('status:"success"') || body.includes("status:'success'"), 'success status');
});

test('createSlidesPresentationSafe_ exists for permission-aware create', () => {
  assert.ok(code.includes('function createSlidesPresentationSafe_'));
});

test('page-report-center opens Google slides like executive UI', () => {
  assert.ok(page.includes('generateMarketingPptx'));
  assert.ok(page.includes('presentationUrl') || page.includes('Google Slides'));
  assert.ok(page.includes('exportPptx'));
});

test('apiPost uses extended timeout for generateMarketingPptx', () => {
  assert.ok(core.includes('generateMarketingPptx'));
  assert.ok(/generateMarketingPptx\s*:\s*180000/.test(core) || core.includes('180000'));
});

test('sanitizeError_ surfaces operational Arabic/Slides messages', () => {
  const start = code.indexOf('function sanitizeError_');
  const body = code.slice(start, start + 800);
  assert.ok(body.includes('looksOperational') || body.includes('Google Slides') || /[\u0600-\u06FF]/.test(body));
});

test('marketing helpers work under mocked SlidesApp (no getLine)', () => {
  const extract = (name) => {
    const start = code.indexOf('function ' + name);
    assert.ok(start >= 0, name);
    let i = start;
    let depth = 0;
    let started = false;
    for (; i < code.length; i++) {
      const ch = code[i];
      if (ch === '{') { depth++; started = true; }
      else if (ch === '}') {
        depth--;
        if (started && depth === 0) { i++; break; }
      }
    }
    return code.slice(start, i);
  };
  const fns = ['marketingAddRect_', 'marketingAddText_'].map(extract).join('\n');
  const calls = [];
  const sandbox = {
    SlidesApp: {
      ShapeType: { RECTANGLE: 'RECTANGLE', TEXT_BOX: 'TEXT_BOX' },
      ParagraphAlignment: { END: 'END', CENTER: 'CENTER', START: 'START' }
    },
    slide: {
      insertShape(type, x, y, w, h) {
        calls.push(['shape', type]);
        return {
          getFill() { return { setSolidFill() {} }; },
          getBorder() { return { setTransparent() {}, setWeight() {}, getLineFill() { return { setSolidFill() {} }; } }; },
          getLine() { throw new Error('getLine must not be called'); }
        };
      },
      insertTextBox(text, x, y, w, h) {
        calls.push(['text', text]);
        return {
          getText() {
            return {
              getTextStyle() {
                return {
                  setFontFamily() { return this; },
                  setFontSize() { return this; },
                  setForegroundColor() { return this; },
                  setBold() { return this; }
                };
              },
              getParagraphStyle() {
                return { setParagraphAlignment() {} };
              }
            };
          }
        };
      }
    }
  };
  vm.runInNewContext(fns + '\nmarketingAddRect_(slide,0,0,10,10,"#fff"); marketingAddText_(slide,"hi",0,0,10,10,{});', sandbox);
  assert.ok(calls.some(c => c[0] === 'shape'));
  assert.ok(calls.some(c => c[0] === 'text'));
});
