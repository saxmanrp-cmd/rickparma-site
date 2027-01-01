import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const flyers = JSON.parse(fs.readFileSync(new URL('../flyers.json', import.meta.url), 'utf8'));
const site = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const manager = fs.readFileSync(new URL('../photo-manager.html', import.meta.url), 'utf8');
const westgate = flyers.find(f => f.name === 'Westgate');

const newlyAddedWestgateDates = [
  '2027-05-09','2027-05-23','2027-06-06','2027-06-20',
  '2027-07-18','2027-08-01','2027-08-15','2027-09-19',
  '2027-10-03','2027-10-17','2027-10-31',
  '2027-11-14','2027-11-28','2027-12-19'
];

test('the existing Westgate flyer links to all 14 newly created 2027 show dates', () => {
  assert.ok(westgate, 'Westgate generic flyer should exist');
  assert.ok(westgate.src.endsWith('.mp4'), 'Westgate reusable video should be preserved');
  for (const date of newlyAddedWestgateDates) {
    assert.ok(westgate.dates.includes(date), 'missing flyer date ' + date);
  }
  assert.ok(westgate.eventIds.length >= 17, 'event-specific links include the future calendar IDs');
  assert.equal(new Set(westgate.eventIds).size, westgate.eventIds.length);
  assert.equal(flyers.length, 6, 'no duplicate media entries should be created');
});

const start = site.indexOf('    function venueFlyerKey(');
const end = site.indexOf('    function fetchEvents()', start);
if (start < 0 || end < start) throw new Error('Venue flyer mapper not found');
const mapperSource = site.slice(start, end);
function mapper(inputFlyers) {
  const sandbox = vm.createContext({
    fmtDateKey:date=>String(date).slice(0,10)
  });
  vm.runInContext(mapperSource, sandbox);
  const map = sandbox.buildFlyerMap(inputFlyers);
  return {map, get:event=>sandbox.flyerForEvent(map,event)};
}

test('website displays the generic Westgate flyer for new dates even before explicit mapping is published', () => {
  const one = mapper([{
    src:westgate.src, name:'Westgate',
    dates:['2027-01-17','2027-03-07'], eventIds:['old-westgate']
  }]);
  const src = one.get({id:'new-westgate',title:'Westgate Bar',start:'2027-12-19'});
  assert.equal(src, westgate.src);
});

test('an explicitly attached event-specific flyer overrides the generic Westgate fallback', () => {
  const special='https://rickparma.com/media/special.png';
  const sample = mapper([
    {name:'Westgate',src:'https://rickparma.com/media/generic.mp4',dates:['2027-01-17','2027-03-07'],eventIds:[]},
    {name:'Special Westgate Show',src:special,dates:['2027-12-19'],eventIds:['special-id']}
  ]);
  assert.equal(sample.get({id:'special-id',title:'Westgate Bar',start:'2027-12-19'}),special);
});

test('ambiguous venue flyers do not silently choose the wrong graphic', () => {
  const sample=mapper([
    {name:'Westgate',src:'https://rickparma.com/media/one.mp4',dates:['2027-01-17','2027-03-07'],eventIds:[]},
    {name:'Westgate',src:'https://rickparma.com/media/two.mp4',dates:['2027-05-09','2027-05-23'],eventIds:[]}
  ]);
  assert.equal(sample.get({id:'unlinked-id',title:'Westgate Bar',start:'2027-07-18'}),'');
});

test('Photo Manager offers the complete upcoming schedule and warns on unpublished changes', () => {
  const script=manager.split('<script>',2)[1].split('</script>',1)[0];
  assert.doesNotThrow(()=>new vm.Script(script));
  assert.match(manager, /listCalendarEvents\(new Date\(\)\.toISOString\(\), "", 500\)/);
  assert.match(manager, /selected ·/);
  assert.match(manager, /NOT on the website\. Reconnect GitHub in Settings/);
});
