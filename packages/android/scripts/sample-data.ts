/**
 * What is in the sample app ("Atlas sample"): a made-up life, as plain data.
 * Nothing here is real: no person, place, or address. `sample-copy.ts` turns
 * it into core's operations. Every number that stands for a day is counted
 * from the day the app is built: below zero is past.
 */
import type { AreaKind, ItemType } from '@atlas/core';

/** A window. Weeks begin on Monday; `week: 0` is this one, `month: 0` this month. */
export type When =
  | 'someday'
  | { readonly day: number }
  | { readonly week: number }
  | { readonly month: number }
  | { readonly period: string }
  /** The `days` days before the date of the item with this key. */
  | { readonly before: string; readonly days: number };

export interface ItemSpec {
  /** A name for the story in `sample-copy.ts`, and for `people`, `related`, and `before`. */
  readonly key?: string;
  /** Left out: the topic's default type. */
  readonly type?: ItemType;
  readonly body?: string;
  /** A number is a day counted from the build. */
  readonly fields?: Readonly<Record<string, string | number>>;
  /** How many days ago it was made. Left out: some time before anything that happened to it. */
  readonly made?: number;
  /** The thought it came from, in the words it was typed in. */
  readonly as?: string;
  /** What it was called at first. */
  readonly was?: string;
  /** The topic it was made in, before it was moved here. Topics are named `area key/title`. */
  readonly from?: string;
  readonly when?: When;
  /** How often its window has ended unfinished, the present window counted. For a window that is over. */
  readonly slips?: number;
  readonly due?: number;
  /** Finished this many days ago. */
  readonly done?: number;
  /** Who or what it waits on. */
  readonly waiting?: string;
  /** Its checklist. One that starts with "x " is ticked. */
  readonly steps?: readonly string[];
  /** The words of each time the thought came back. */
  readonly again?: readonly string[];
  /** A routine's log: this many times, so many days apart, the last one so many days ago. */
  readonly log?: { readonly times: number; readonly every: number; readonly last: number };
  readonly archived?: number;
  readonly private?: true;
  /** Keys of people it has to do with. */
  readonly people?: readonly string[];
  readonly related?: string;
  readonly links?: readonly { readonly kind: 'url' | 'folder' | 'repo' | 'thread'; readonly to: string; readonly label?: string }[];
}

export interface TopicSpec {
  readonly key?: string;
  readonly title: string;
  readonly type?: ItemType;
  readonly project?: true;
  readonly body?: string;
  readonly when?: When;
  readonly due?: number;
  readonly done?: number;
  readonly archived?: number;
  readonly items: readonly (string | readonly [string, ItemSpec])[];
}

export interface AreaSpec {
  readonly key: string;
  readonly title: string;
  readonly kind: AreaKind;
  readonly reference?: true;
  readonly body?: string;
  readonly private?: true;
  readonly archived?: number;
  /** How many days ago it was made. */
  readonly made: number;
  readonly topics: readonly TopicSpec[];
}

export const AREAS: readonly AreaSpec[] = [
  {
    key: 'garden', title: 'Garden', kind: 'area', made: 420,
    body: 'The back garden: four raised beds, the greenhouse, two apple trees, and a pond that leaks a little. The far corner stays wild on purpose.',
    topics: [
      {
        key: 'beds', title: 'New vegetable beds', project: true, type: 'task', when: { period: 'next' }, due: 95,
        body: 'Two more beds along the south fence, ready before anything has to be planted out. Untreated larch, nothing painted, and a path between them wide enough for the wheelbarrow.',
        items: [
          ['Measure the strip along the south fence', { done: 24, as: 'measure south fence strip' }],
          ['Order the larch boards', { key: 'larch', waiting: 'the sawmill to say when they cut larch again', again: ['larch boards??', 'did I ever order the boards for the beds'] }],
          ['Build the two bed frames', { key: 'frames', made: 58, steps: ['x Cut the boards to length', 'x Drill the corner posts', 'Screw the frames together', 'Level the ground', 'Line them with cardboard'], when: { month: 3 }, body: 'Corner posts go 30 cm into the ground. Pre-drill everything: larch splits.' }],
          ['Fill the beds with topsoil and last year’s compost', { when: { month: 4 } }],
          'Lay wood chips on the path between the beds',
          ['Decide what goes in which bed this year, so nothing follows itself', { due: 45 }],
        ],
      },
      {
        key: 'veg', title: 'Vegetables', type: 'task',
        items: [
          ['Pick the last leeks', { done: 0, made: 9 }],
          ['Sow broad beans under fleece', { when: { month: 1 } }],
          ['Squash “Uchiki Kuri” keeps until spring in the cellar', { type: 'fact' }],
          ['Order seeds with Desmond to share the packets', { people: ['desmond'], when: { week: 2 } }],
          ['Dig over the old potato bed', { done: 29 }],
          ['Start the tomato seeds indoors', { key: 'tomato', when: { month: 2 }, again: ['start tomato seeds', 'tomato seeds inside before it gets late', 'tomatoes! seeds!'], as: 'start tomato seeds inside' }],
          ['Order seed potatoes', { when: { week: 3 }, due: 30 }],
          ['Plant the garlic', { when: { period: 'before' }, done: 41 }],
          ['Net the kale before the pigeons find it', { when: { day: -4 }, slips: 2 }],
          ['Pull out the last of the beetroot', { done: 6 }],
          ['Beans did best against the greenhouse wall', { type: 'fact', fields: { source: 'last summer’s notes' } }],
          ['Three sisters bed: maize, beans, and squash together', { type: 'idea', when: 'someday' }],
        ],
      },
      {
        title: 'Herbs', type: 'task',
        items: [
          ['Sow parsley, it takes forever', { when: { month: 2 } }],
          ['Dry the last sage', { when: { period: 'before' }, done: 52 }],
          ['Divide the chives', { when: { month: 3 } }],
          ['Move the rosemary somewhere drier', { again: ['rosemary is too wet where it is', 'move rosemary', 'rosemary!!', 'the rosemary looks bad again'] , key: 'rosemary' }],
          ['Mint only ever in a pot', { type: 'fact', body: 'It came up through the paving last time.' }],
        ],
      },
      {
        title: 'Fruit trees', type: 'task',
        items: [
          ['Pick up the windfalls', { done: 66 }],
          ['Tie the young tree to its stake again', { done: 15 }],
          ['Prune the apple trees', { key: 'prune', when: { week: 0 }, due: 20, steps: ['x Sharpen the pruning saw', 'The old tree', 'The young tree', 'Burn or shred the cuttings'], body: 'Take out what is dead, what crosses, and what points inwards, and then stop. Last year I took too much.' }],
          ['The old tree is a Belle de Boskoop, the young one was sold without a name', { type: 'fact' }],
          ['Renew the grease bands', { when: { period: 'before' }, done: 55 }],
          ['Ask Desmond for a cutting of his plum', { people: ['desmond'], when: { month: 1 } }],
        ],
      },
      {
        title: 'Compost', type: 'task',
        items: [
          ['Turn the compost', { type: 'routine', key: 'turnCompost', fields: { rhythm: 'monthly' }, log: { times: 7, every: 31, last: 19 } }],
          ['Sieve the finished heap', { when: { month: 1 } }],
          ['Two parts brown to one part green, and never cooked food', { type: 'fact', fields: { value: '2 : 1', source: 'the allotment newsletter' } }],
        ],
      },
      {
        title: 'Tools and shed', type: 'fact',
        items: [
          ['Pruning shears live in the shed drawer, left side', { again: ['where are the pruning shears'] }],
          ['Oil the shed hinges', { type: 'task', key: 'hinges', done: 0, made: 12 }],
          ['Fix the shed roof before the felt lifts any further', { type: 'task', key: 'shedRoof', when: { week: -1 }, slips: 4, again: ['shed roof', 'shed roof leaks onto the mower', 'roof felt on the shed is lifting', 'SHED ROOF', 'fix shed roof already'], body: 'The felt is loose along the north edge. Needs a dry day, a roll of felt, clout nails, and somebody to hold the ladder.' }],
          ['Sharpen the mower blade', { type: 'task', when: { month: 2 }, again: ['mower blade is blunt'] }],
          ['Spare key for the shed: the password manager says where', { type: 'secret_pointer' }],
        ],
      },
      {
        title: 'Watering', type: 'task',
        items: [
          ['Buy a hose splitter', { key: 'splitter', again: ['hose splitter', 'get hose splitter', 'two hoses one tap → splitter', 'hose splitter again'], as: 'hose splitter' }],
          ['Drain the outside tap before the frost', { when: { period: 'before' }, done: 33 }],
          ['Second water butt behind the greenhouse', { type: 'idea', when: 'someday' }],
        ],
      },
      {
        title: 'Greenhouse', type: 'task',
        items: [
          ['Put up the shelf for the seedlings', { when: { month: 1 }, people: ['bashir'] }],
          ['Minimum last night was −2 °C inside', { type: 'fact', fields: { value: '−2 °C' } }],
          ['Replace the cracked pane by the door', { key: 'pane', due: -5, body: 'Measure twice. The clips are in the jar on the windowsill.' }],
          ['Wash the glass inside and out', { when: { week: 2 } }],
          ['Check the seed trays for mice', { type: 'routine', key: 'mice', fields: { rhythm: 'weekly' }, log: { times: 9, every: 7, last: 2 } }],
        ],
      },
      {
        title: 'Pond', type: 'task',
        items: [
          ['Find where the pond leaks', { when: { month: 4 }, steps: ['Let it settle and mark the level', 'Check the edge by the pump first', 'Patch it'] }],
          ['Rake out the leaves', { done: 13 }],
          ['Frogs were back on the second warm night of the year', { type: 'keepsake', fields: { saidOn: -290 } }],
        ],
      },
      {
        title: 'Flowers', type: 'task',
        items: [
          ['Lift the dahlias', { when: { period: 'before' }, done: 38 }],
          ['Collect the hollyhock seeds', { done: 85 }],
          ['Plant the tulip bulbs that are still in the paper bag', { when: { day: -9 }, slips: 3, again: ['tulips are still in the bag', 'plant the tulips'], key: 'tulips' }],
          ['Cut back the asters', { done: 9 }],
          ['A border that has something in flower every month', { type: 'idea', body: 'Snowdrops, crocus, tulips, alliums, foxgloves, lavender, dahlias, asters, hellebores. What is missing is August.' }],
        ],
      },
      {
        title: 'Lawn and paths', type: 'task',
        items: [
          ['Reset the loose paving stone by the back door', { done: 71 }],
          ['Edge the lawn', { from: 'garden/Flowers', when: { month: 3 } }],
        ],
      },
      {
        title: 'To buy', type: 'task',
        items: [
          ['Fleece for the cold frame', { done: 2 }],
          ['Twine, the green kind that rots', { when: { week: 1 } }],
          ['Ten bags of topsoil', { when: { month: 3 } }],
          ['Copper tape for the pots', {}],
        ],
      },
      {
        title: 'Pests and diseases', type: 'fact',
        items: [
          ['Blight arrives in the second wet week of July', { body: 'Two years running. Pick everything that is nearly ripe as soon as the forecast turns, and take the leaves off, not onto the compost.' }],
          ['Nematodes only work above 5 °C', { fields: { value: '5 °C', source: 'the packet' } }],
        ],
      },
      { title: 'Wildlife corner', items: [['Leave the log pile alone until May', { type: 'fact' }]] },
    ],
  },
  {
    key: 'house', title: 'House', kind: 'asset', made: 415,
    body: 'Repairs, chores, and where things are.',
    topics: [
      {
        key: 'shelves', title: 'Hallway shelves', project: true, type: 'task', when: { period: 'now' }, due: 9,
        body: 'Shelves over the whole wall between the front door and the stairs. Shoes at the bottom, books at the top, and a gap at the height of a coat.',
        items: [
          ['Draw the wall with the pipes and cables on it', { done: 16 }],
          ['Buy the brackets', { done: 7 }],
          ['Sand and oil the boards', { key: 'sand', was: 'Sand boards', done: 0, made: 20 }],
          ['Find the studs and mark them', { key: 'studs', steps: ['Borrow the stud finder', 'Mark both edges in pencil'] }],
          ['Hang the lower three shelves', { was: 'Hang the shelves', when: { day: 2 } }],
          ['Hang the upper two', { when: { day: 16 } }],
          'Fill the old screw holes',
        ],
      },
      {
        title: 'Kitchen', type: 'task',
        items: [
          ['Clean behind the oven', { archived: 25 }],
          ['Oil the wooden worktop', { type: 'routine', fields: { rhythm: 'monthly' }, log: { times: 4, every: 32, last: 21 } }],
          ['Fix the dripping tap', { key: 'tap', when: { week: 0 }, again: ['tap drips', 'kitchen tap still dripping', 'fix tap'], body: 'It is the cartridge, not the washer. The number is on the underside of the handle.' }],
          ['Seal the gap behind the worktop', { when: { day: -6 } }],
          ['Descale the kettle', { type: 'routine', key: 'kettle', fields: { rhythm: 'monthly' }, log: { times: 6, every: 30, last: 34 } }],
          ['Rehang the cupboard door that catches', { done: 28 }],
        ],
      },
      {
        title: 'Bathroom', type: 'task',
        items: [
          ['Put up a second towel rail', { when: { month: 1 } }],
          ['New shower head', { when: { period: 'before' }, done: 76 }],
          ['Regrout the shower corner', { key: 'grout', when: { period: 'clearout' }, slips: 1 }],
          ['Replace the extractor fan', { waiting: 'the electrician, who said “after the holidays”', due: -11 }],
          ['Bleed the radiator', { when: { period: 'before' }, done: 48 }],
        ],
      },
      {
        title: 'Paint and walls', type: 'fact',
        items: [
          ['Living room: warm white, eggshell', { fields: { value: 'two coats over the primer', source: 'the lid of the tin in the cellar' } }],
          ['Touch up the stairwell where the bookcase scraped it', { type: 'task', key: 'stairwell', when: { period: 'clearout' }, slips: 2 }],
          ['Hallway: the grey that looked blue in the shop and is blue on the wall', { fields: { value: 'do not buy again' } }],
          ['Paint the inside of the front door', { type: 'task', when: { month: 5 } }],
        ],
      },
      {
        title: 'Appliances', type: 'fact',
        items: [
          ['Washing machine manual', { type: 'file', body: 'Scanned; it is in the documents folder under House. Page 14 has the error codes.', links: [{ kind: 'folder', to: '/srv/sample/documents/house', label: 'House documents' }] }],
          ['Boiler pressure should stand between 1 and 1.5', { fields: { value: '1 to 1.5 bar' } }],
          ['Error E18 on the washing machine is the pump filter, every time', {}],
          ['Fridge bulb is a small screw fitting, 15 W', { fields: { value: 'E14, 15 W' } }],
        ],
      },
      {
        title: 'Chores', type: 'routine',
        items: [
          ['Change the bed linen', { fields: { rhythm: 'every-two-weeks' }, log: { times: 7, every: 14, last: 6 } }],
          ['Air the cellar', { fields: { rhythm: 'weekly' } }],
          ['Water the plants', { key: 'plants', fields: { rhythm: 'weekly' }, log: { times: 16, every: 7, last: 0 }, made: 200 }],
          ['Laundry', { key: 'laundry', fields: { rhythm: 'weekly' }, log: { times: 14, every: 7, last: 5 } }],
          ['Vacuum the stairs', { fields: { rhythm: 'every-two-weeks' }, log: { times: 6, every: 15, last: 17 } }],
          ['Take the glass to the bottle bank', { fields: { rhythm: 'monthly' }, log: { times: 5, every: 33, last: 11 } }],
          ['Empty the kitchen compost bin', { fields: { rhythm: 'daily' }, log: { times: 20, every: 1, last: 1 } }],
          ['Test the smoke alarms', { fields: { rhythm: 'monthly' }, log: { times: 4, every: 35, last: 40 }, due: -2 }],
        ],
      },
      {
        title: 'To buy', type: 'task',
        items: [
          ['Masking tape', { done: 12 }],
          ['A longer extension lead', { when: { week: 2 } }],
          ['Wood oil', { done: 23 }],
          ['Light bulbs for the landing', { again: ['landing bulb is out'], done: 3 }],
          ['A door mat that is not slippery', { was: 'New door mat', when: { week: 1 } }],
          ['Felt pads for the chairs', { again: ['felt pads', 'chairs scratch the floor', 'felt pads chairs'], key: 'pads' }],
          ['Drain strainer', {}],
        ],
      },
      {
        title: 'Neighbours and friends', type: 'person',
        items: [
          ['Ilse (has the spare key)', { key: 'ilse', fields: { knownFrom: 'the flat upstairs' } }],
          ['Wren (organises everything, forgets the tickets)', { key: 'wren', fields: { knownFrom: 'the walking group', birthday: -12700 } }],
          ['Bashir (owns every tool there is)', { key: 'bashir', fields: { knownFrom: 'the bike workshop', contact: 'in the phone’s contacts' } }],
          ['Desmond (plums, ladders, patience)', { key: 'desmond', fields: { knownFrom: 'the allotment, two plots down' } }],
          ['Invite everybody for soup', { type: 'task', when: { month: 1 }, people: ['ilse', 'wren', 'bashir', 'desmond'] }],
        ],
      },
      {
        title: 'Clear out the cellar', project: true, type: 'task', when: { period: 'clearout' }, done: 14, key: 'cellar',
        items: [
          ['Sort the paint tins', { done: 26 }],
          ['Give away the camp beds', { done: 22 }],
          ['Take the broken shelving to the tip', { done: 18 }],
          ['Label the boxes that stay', { done: 14 }],
        ],
      },
      {
        title: 'Loft insulation', project: true, type: 'task', archived: 90,
        body: 'Looked into and dropped: there is more up there already than we thought.',
        items: [['Measure the depth between the joists', { done: 120 }], ['Ask for two offers', { done: 101 }], 'Decide between wool and cellulose'],
      },
    ],
  },
  {
    key: 'bike', title: 'Bike', kind: 'asset', made: 400,
    body: 'The green touring bike, and the folding one that lives in the hall.',
    topics: [
      {
        title: 'Maintenance', type: 'task',
        items: [
          ['Grease the seat post', { done: 45 }],
          ['Replace the gear cable', { when: { week: 2 }, steps: ['Cut the housing', 'Thread the cable', 'Index the gears'] }],
          ['Put the mudguards back on', { done: 90 }],
          ['New bar tape', { archived: 34 }],
          ['Clean and oil the chain', { type: 'routine', key: 'chain', fields: { rhythm: 'every-two-weeks' }, log: { times: 11, every: 15, last: 8 } }],
          ['Replace the rear tyre', { key: 'tyre', when: { month: 0 }, due: 6, again: ['rear tyre is worn', 'new back tyre for the bike'], steps: ['x Order the tyre', 'Fit it', 'Pump it up again the next day'] }],
          ['Fix the squeaky brake', { waiting: 'the workshop to have the pads in', again: ['brake squeaks', 'squeaky brake', 'brake is embarrassing now'] }],
          ['True the front wheel', { when: 'someday' }],
          ['Patch the inner tube', { done: 37 }],
          ['Tighten the headset', { done: 1 }],
        ],
      },
      {
        title: 'Parts to buy', type: 'task',
        items: [
          ['Brake pads, the long ones', { done: 60 }],
          ['A bell that can be heard over a tram', { again: ['new bell for the bike', 'louder bell'], key: 'bell' }],
          ['Spare spokes, both lengths', { from: 'bike/Maintenance', was: 'Spokes', when: { month: 1 } }],
        ],
      },
      {
        key: 'light', title: 'Dynamo light build', project: true, type: 'task', when: { period: 'now' },
        body: 'A front light that needs no charging. The hub is there; the wiring and the mount are not.',
        items: [
          ['Lace the dynamo hub into the front wheel', { done: 80, people: ['bashir'] }],
          ['Solder the rectifier', { when: { week: 4 } }],
          ['3D-print or bend a mount for the lamp', { body: 'Bending is quicker. Printing looks better. Bashir has a printer.', people: ['bashir'], links: [{ kind: 'repo', to: 'https://example.com/dynamo-mount.git', label: 'the mount’s drawings' }] }],
          ['Ride home in the dark and see', { when: { week: 5 } }],
        ],
      },
      {
        title: 'Rides', type: 'idea',
        items: [
          ['The old railway line, all the way to the viaduct', { when: { month: 4 } }],
          ['Sunrise from the hill behind the brickworks', {}],
          ['Ride to the sea and take the train back', { done: 0, type: 'task', made: 40 }],
          ['River loop, out on the left bank and back on the right', { body: 'About 46 km, flat, one steep bit at the weir. Café at the halfway point is closed on Mondays.' }],
          ['Three reservoirs in one day', { when: 'someday' }],
          ['Spring audax, 200 km', { type: 'date', key: 'audax', fields: { date: 108 } }],
          ['Train for the audax', { type: 'task', when: { before: 'audax', days: 56 }, steps: ['60 km', '100 km', '140 km with hills', 'A night ride'] }],
        ],
      },
      {
        title: 'Facts', type: 'fact',
        items: [
          ['Tyres: 37-622, up to 5 bar', { fields: { value: '37-622' } }],
          ['Frame number is in the password manager, under Bike', { type: 'secret_pointer' }],
          ['Bottom bracket is a square taper, 113 mm', { fields: { value: '113 mm', source: 'measured it, twice' } }],
        ],
      },
    ],
  },
  {
    key: 'club', title: 'Film club', kind: 'role', made: 390,
    body: 'Every other Thursday in the back room of the library. I look after the programme and the projector.',
    topics: [
      {
        title: 'People', type: 'person',
        items: [
          ['Ottilie (runs the room and the keys)', { key: 'ottilie', fields: { knownFrom: 'film club, from the first evening', contact: 'in the phone’s contacts' } }],
          ['Femi (subtitles, and most of the jokes)', { key: 'femi', fields: { knownFrom: 'film club', birthday: -11300 } }],
          ['Marisol (posters)', { key: 'marisol', fields: { knownFrom: 'the print workshop' } }],
          ['Henrik (projector, sound, anything with a cable)', { key: 'henrik', fields: { knownFrom: 'film club' } }],
          ['Tamsin (new this season)', { key: 'tamsin', fields: { knownFrom: 'came with Femi' } }],
        ],
      },
      {
        title: 'Schedule', type: 'date',
        items: [
          ['Next screening', { key: 'screening', fields: { date: 12 } }],
          ['Members’ meeting', { fields: { date: 33 } }],
          ['Silent film with live piano', { fields: { date: 61 }, people: ['ottilie'] }],
          ['Outdoor screening', { fields: { date: 176 } }],
          ['Last screening before the break', { fields: { date: -9 } }],
        ],
      },
      {
        title: 'To-dos', type: 'task',
        items: [
          ['Order the new cable for the projector', { done: 13, people: ['henrik'] }],
          ['Thank the library for the extra hour', { done: 27 }],
          ['Update the member list', { when: { month: 1 } }],
          ['Find out who has the film about the lighthouse keeper', { when: { day: -2 }, people: ['femi', 'tamsin'] }],
          ['Buy a second extension reel', { archived: 41 }],
          ['Send round the poll for the next three films', { key: 'poll', when: { day: 0 }, due: 1, people: ['femi'] }],
          ['Ask Henrik about the hum on the left speaker', { waiting: 'Henrik to bring his tester', people: ['henrik'] }],
          ['Book the back room for the next half-year', { key: 'room', due: -3, people: ['ottilie'], again: ['book the room!!', 'has anyone booked the back room'] }],
          ['Collect the poster proofs from Marisol', { when: { week: 1 }, people: ['marisol'] }],
          ['Write up the last meeting', { done: 4 }],
          ['Return the borrowed screen', { done: 30, people: ['henrik'] }],
          ['Projector check', { type: 'routine', key: 'projector', fields: { rhythm: 'every-two-weeks' }, log: { times: 8, every: 14, last: 9 } }],
          ['Put out the chairs', { key: 'chairs', done: 51 }],
        ],
      },
      {
        key: 'shorts', title: 'Short film night', project: true, type: 'task', when: { period: 'next' }, due: 84,
        body: 'Eight films of under ten minutes, made by people within cycling distance. One evening, one interval, soup.',
        items: [
          ['Write the call for entries', { done: 5, people: ['femi'] }],
          ['Put up posters in the library, the print workshop, and the two cafés', { people: ['marisol'], when: { week: 9 } }],
          ['Ask the library whether we may stay until eleven', { waiting: 'an answer from the library', people: ['ottilie'] }],
          ['Watch everything that comes in and make a list of ten', { when: { month: 3 } }],
          ['Find a pot big enough for the soup', { when: { period: 'next' } }],
          'Decide the order: something funny first, the long one before the interval',
        ],
      },
      {
        title: 'Admin links', type: 'link',
        items: [
          ['Shared programme sheet', { fields: { url: 'https://example.com/film-club/programme', purpose: 'who shows what, and when' } }],
          ['Library room booking form', { fields: { url: 'https://example.com/library/rooms', purpose: 'the back room; opens three months ahead' } }],
          ['Screening licences explained', { fields: { url: 'https://example.com/licences', purpose: 'what a non-profit showing needs' } }],
          ['Subtitle archive', { fields: { url: 'https://example.com/subtitles', purpose: '' } }],
        ],
      },
      {
        title: 'Ideas', type: 'idea',
        items: [
          ['Invite somebody who worked as a projectionist', { people: ['henrik'] }],
          ['Film and soup: every film gets its own soup', { again: ['a soup for every film'] }],
          ['A season of films set in one room', { body: 'There are more of them than you would think: courtroom, lifeboat, kitchen, lift, phone box.' }],
          ['Double bill: the original and the remake, with a vote', {}],
          ['Everybody brings the film they were too young for', { again: ['films we were too young for'] }],
          ['Show the trailers from the year the library was built', { when: 'someday' }],
          ['“If the sound fails, we have a silent film.”', { type: 'keepsake', fields: { saidBy: 'Henrik', saidOn: -140 } }],
        ],
      },
    ],
  },
  {
    key: 'studies', title: 'Studies', kind: 'work', made: 330,
    body: 'The evening course in statistics, the paper for it, and Spanish.',
    topics: [
      {
        key: 'paper', title: 'Term paper on tide mills', project: true, type: 'task', when: { period: 'now' }, due: 38,
        body: 'Did tide mills run by the clock or by the moon? Twenty pages. The mill books give the hours; the tide tables can be worked out backwards.',
        items: [
          ['Choose the three mills', { done: 44 }],
          ['Photograph the mill books in the archive', { done: 21, steps: ['x First book', 'x Second book', 'x Third book, the damaged one'] }],
          ['Type up the hours from the second mill book', { key: 'hours', when: { week: 0 }, steps: ['x January to April', 'x May to August', 'September to December', 'Check twenty lines at random'] }],
          ['Work out the tides for those dates', { when: { week: 1 }, links: [{ kind: 'thread', to: 'tide-tables-backwards', label: 'how the tables were worked out' }] }],
          ['Draw the one chart that says it all', { when: { week: 2 }, body: 'Hours worked across, height of the tide up, one dot for each day. If the dots make a band, the moon wins.' }],
          ['Write the first draft', { key: 'draft', was: 'Write the paper', when: { week: 3 }, due: 24 }],
          ['Send the draft to Noor', { when: { before: 'hearing', days: 14 }, people: ['noor'] }],
          ['The third book counts the hours from sunrise, not from midnight', { type: 'fact', fields: { source: 'its first page' } }],
          ['The archive closes at four on Wednesdays', { type: 'fact' }],
          ['Ask whether the paper may be longer than twenty pages', { done: 10 }],
        ],
      },
      {
        title: 'Statistics course', type: 'task',
        items: [
          ['Hand in exercise sheet 8', { due: 18, when: { week: 2 } }],
          ['Swap notes with Noor for the lecture I missed', { done: 16, people: ['noor'] }],
          ['Standard error is the deviation divided by the root of n', { type: 'fact', fields: { value: 's / √n' } }],
          ['Hand in exercise sheet 7', { key: 'sheet7', due: 4, when: { week: 0 } }],
          ['Hand in exercise sheet 6', { done: 8 }],
          ['Hand in exercise sheet 5', { done: 22 }],
          ['Read the chapter on confidence intervals again, slowly', { when: { day: -3 }, slips: 3, again: ['confidence intervals', 'still do not get confidence intervals'], key: 'intervals' }],
          ['Oral exam', { type: 'date', key: 'hearing', fields: { date: 50 } }],
          ['Go over old exam questions', { when: { before: 'hearing', days: 21 }, steps: ['Set A', 'Set B', 'Set C against the clock'] }],
          ['A p-value is not the chance that the hypothesis is true', { type: 'fact', body: 'It is the chance of data at least this odd if the hypothesis were true. Written here because I get it wrong every single time.' }],
        ],
      },
      {
        title: 'Spanish', type: 'task',
        items: [
          ['Watch one film a month without subtitles', { type: 'idea' }],
          ['Return the grammar book to Yuki', { done: 35, people: ['yuki'] }],
          ['Vocabulary, ten minutes', { type: 'routine', key: 'vocab', fields: { rhythm: 'daily' }, log: { times: 24, every: 1, last: 0 } }],
          ['Conversation with Yuki', { type: 'routine', fields: { rhythm: 'weekly' }, log: { times: 8, every: 7, last: 6 }, people: ['yuki'] }],
          ['Learn the past tenses properly', { when: { month: 2 } }],
          ['“Sobremesa”: staying at the table and talking after the meal', { type: 'keepsake', fields: { saidBy: 'Yuki' } }],
        ],
      },
      {
        title: 'People', type: 'person',
        items: [
          ['Noor: reads every draft', { key: 'noor', fields: { knownFrom: 'the statistics course' } }],
          ['Yuki: an hour of Spanish, once a week', { key: 'yuki', fields: { knownFrom: 'the language exchange board' } }],
          ['Casimir: the archive’s reading room', { key: 'casimir', fields: { knownFrom: 'the archive', contact: 'ask at the desk' } }],
        ],
      },
      {
        title: 'Links and files', type: 'link',
        items: [
          ['Photographs of the mill books', { type: 'file', body: '212 pictures, in the order of the pages.', links: [{ kind: 'folder', to: '/srv/sample/documents/studies/mill-books' }] }],
          ['Course page', { fields: { url: 'https://example.com/statistics', purpose: 'sheets and dates' } }],
          ['How to cite a manuscript', { fields: { url: 'https://example.com/citing-manuscripts', purpose: 'for the mill books' } }],
          ['Map of tide mills, 1820', { type: 'file', body: 'The scan is good; the legend is on the back and was not scanned.', links: [{ kind: 'folder', to: '/srv/sample/documents/studies/maps' }] }],
          ['Tide table script', { links: [{ kind: 'repo', to: 'https://example.com/tides.git' }], fields: { url: 'https://example.com/tides', purpose: 'works the tides out backwards' } }],
        ],
      },
    ],
  },
  {
    key: 'travel', title: 'Travel', kind: 'area', made: 360,
    topics: [
      {
        key: 'hut', title: 'Weekend in the hut', project: true, type: 'task', when: { period: 'now' }, due: 21,
        body: 'Four people, three beds, one stove. We walk in on the Friday.',
        items: [
          ['Book the hut', { done: 50 }],
          ['Ask Wren about the second stove', { waiting: 'Wren to look in the cellar', people: ['wren'] }],
          ['Pack for the hut', { when: { before: 'hutDate', days: 5 }, steps: ['Sleeping bags', 'Lamp and spare batteries', 'Coffee', 'Matches, dry', 'Cards'] }],
          ['Walk to the hut', { type: 'date', key: 'hutDate', fields: { date: 23 } }],
          ['Buy the train tickets', { key: 'tickets', due: 5, when: { week: 0 }, people: ['wren', 'ilse'] }],
          ['Cook the big pot of beans the evening we arrive', { when: { period: 'weekendA' } }],
          ['Swim, if anybody dares', { type: 'idea', when: { period: 'weekendA' } }],
          ['The key is under the third step, not the second', { type: 'fact' }],
        ],
      },
      {
        key: 'coast', title: 'Coast path, seven days', project: true, type: 'task', when: { month: 5 }, due: 130,
        body: 'From the lighthouse to the estuary, staying in a different place each night. Not more than twenty kilometres a day.',
        items: [
          ['Choose the direction: wind behind or sun in front', { due: 40 }],
          ['Book the first and the last night', { due: 70 }],
          'Work out the ferry times',
          ['Break in the new boots', { when: { month: 3 } }],
          ['Tide crossing at the estuary only two hours either side of low water', { type: 'fact', fields: { source: 'the harbour notice board' } }],
          ['Send a postcard from the lighthouse', { type: 'idea' }],
        ],
      },
      {
        title: 'Packing', type: 'fact',
        items: [
          ['The small stove burns 90 minutes on one can', { fields: { value: '90 min' } }],
          ['Mend the zip of the sleeping bag', { type: 'task', done: 31 }],
          ['What I never used last time', { body: 'The second jumper. The travel iron. Both books. The big towel.\n\nWhat I missed: string, a second spoon, and a pen that writes when it is cold.' }],
          ['Rain trousers are in the green bag', {}],
          ['Re-proof the tent', { from: 'house/To buy', type: 'task', when: { month: 4 } }],
        ],
      },
      {
        title: 'Places to go', type: 'idea',
        items: [
          ['The island with one road', {}],
          ['A town that only has steps', { archived: 77 }],
          ['The night train north', { again: ['night train north', 'look up the night train'], key: 'nightTrain' }],
          ['A week of canals in a boat that is too small', { when: 'someday' }],
          ['The museum of clocks', { type: 'task', when: { period: 'weekendB' }, related: 'paper' }],
          ['Somewhere with a proper dark sky', {}],
        ],
      },
      {
        title: 'Before leaving', type: 'task',
        items: [
          ['Ask Ilse to water the plants while we are away', { when: { week: 2 }, people: ['ilse'], related: 'plants' }],
          ['Check when the passport runs out', { done: 19 }],
          ['Empty the fridge, then empty it again', { when: { period: 'weekendA' } }],
          ['Charge everything the night before', {}],
        ],
      },
    ],
  },
  {
    key: 'cooking', title: 'Cooking', kind: 'reference', reference: true, made: 380,
    body: 'What worked, and what to try next.',
    topics: [
      {
        title: 'Bread', type: 'link',
        items: [
          ['No-knead loaf', { fields: { url: 'https://example.com/no-knead-loaf', purpose: 'the one that always works' }, again: ['that bread recipe without kneading'] }],
          ['Feed the sourdough', { type: 'routine', key: 'sourdough', fields: { rhythm: 'weekly' }, log: { times: 12, every: 7, last: 3 } }],
          ['More caraway than you think', { type: 'keepsake', fields: { saidBy: 'the baker on the corner' } }],
          ['Rye needs two hours longer in this kitchen', { from: 'cooking/Kitchen facts', type: 'fact', fields: { value: '+ 2 hours' } }],
          ['Bake for the neighbours', { type: 'task', key: 'bake', when: { day: 1 } }],
        ],
      },
      {
        title: 'Weeknight dinners', type: 'idea',
        items: [
          ['Fried rice from yesterday’s rice', { body: 'Cold rice, hot pan, and leave it alone.' }],
          ['Roast cauliflower with tahini', {}],
          ['Lentils with too much garlic', { body: 'Red lentils, a whole head of garlic, cumin, lemon at the end. Twenty-five minutes, one pot.' }],
          ['Leek and potato soup', { body: 'Do not brown the leeks. Keep a handful of raw potato back and grate it in at the end.' }],
          ['Noodles with peanut sauce', {}],
          ['Eggs in tomato, bread to mop', {}],
          ['The bean stew that Bashir makes', { people: ['bashir'] }],
        ],
      },
      {
        title: 'Preserves', type: 'fact',
        items: [
          ['Make quince jelly', { type: 'task', done: 64 }],
          ['Salt lemons', { type: 'task', when: { month: 1 } }],
          ['Damson jam: 1 kg fruit, 700 g sugar', { fields: { value: '1 kg : 700 g' } }],
          ['Label the jars', { type: 'task', done: 63 }],
          ['Pickled radishes keep three weeks at most', {}],
          ['Boil the jars, not only the lids', { again: ['do the jars need boiling'] }],
        ],
      },
      {
        title: 'To try', type: 'idea',
        items: [
          ['Smoked aubergine without a smoker', { type: 'link', fields: { url: 'https://example.com/smoked-aubergine', purpose: 'on the gas flame' } }],
          ['Dumplings, a hundred at once, with help', { people: ['femi', 'tamsin'] }],
          ['Oat milk that is not slimy', {}],
          ['A cake for somebody who says they do not like cake', {}],
        ],
      },
      {
        title: 'Kitchen facts', type: 'fact',
        items: [
          ['The oven runs 15 degrees hot', { fields: { value: '− 15 °C', source: 'the loose thermometer' } }],
          ['One of our cups is 240 ml', { fields: { value: '240 ml' } }],
          ['Sharpen the big knife', { from: 'house/Kitchen', type: 'task', when: { week: -1 }, again: ['knife is blunt'] }],
          ['The blue casserole does not like the dishwasher', {}],
        ],
      },
    ],
  },
  {
    key: 'books', title: 'Books', kind: 'reference', reference: true, made: 370,
    topics: [
      {
        title: 'To read', type: 'idea',
        items: [
          ['The travel diary Casimir showed me in the archive', { people: ['casimir'] }],
          ['A book about how bridges fail', { archived: 58 }],
          ['A history of the pencil', {}],
          ['The novel with the lighthouse on the cover that Tamsin keeps mentioning', { people: ['tamsin'], again: ['what was the lighthouse book called'] }],
          ['Letters from a harbour master', { related: 'coast' }],
          ['Something short about knots', {}],
          ['The second volume of the one I finished on the train', {}],
          ['Poems, one a day, no more', { when: 'someday' }],
        ],
      },
      {
        title: 'Reading now', type: 'task',
        items: [
          ['Finish the book about salt marshes', { when: { month: 0 }, body: 'Page 212. The chapter about sheep is better than it sounds.' }],
          ['The long novel, fifty pages a week', { type: 'routine', fields: { rhythm: 'weekly' }, log: { times: 6, every: 8, last: 4 } }],
          ['Finish the detective story before it is due back', { done: 11 }],
          ['Finish the book on clocks', { when: { period: 'before' }, done: 58, related: 'paper' }],
        ],
      },
      {
        title: 'Lent out and borrowed', type: 'task',
        items: [
          ['Take the library books back', { key: 'library', due: -1, again: ['library books are due', 'library books!'], when: { week: 0 } }],
          ['Get the atlas of islands back from Desmond', { waiting: 'Desmond to find it', people: ['desmond'] }],
          ['Give Ilse her cookbook', { done: 17, people: ['ilse'] }],
        ],
      },
      {
        title: 'Quotes', type: 'keepsake',
        items: [
          ['“A map is a way of not going there yet.”', { fields: { saidBy: 'a stranger on the ferry', saidOn: -210 } }],
          ['“You can only mend what you have looked at.”', { fields: { saidBy: 'Desmond' } }],
          ['“Every shelf is a promise.”', { fields: { saidBy: 'Marisol', saidOn: -75 } }],
          ['“First the soup, then the argument.”', { fields: { saidBy: 'Ottilie', saidOn: -160 } }],
        ],
      },
      {
        title: 'Notes', type: 'fact',
        items: [
          ['The word “atlas” for a book of maps comes from a title page', { fields: { source: 'the preface of an old one' } }],
          ['Salt marshes grow about as fast as the sea rises, up to a point', { fields: { source: 'the salt marsh book, chapter 3' } }],
          ['Pencils were wrapped in string before they were cased in wood', { fields: { source: 'heard on the radio' } }],
        ],
      },
    ],
  },
  {
    key: 'gifts', title: 'Gifts and surprises', kind: 'area', private: true, made: 300,
    body: 'Private: nobody reads this one, agents included.',
    topics: [
      {
        title: 'Ideas', type: 'idea',
        items: [
          ['For Bashir: a tool he does not have, if there is one', { people: ['bashir'] }],
          ['For Wren: a map case that keeps the rain out', { people: ['wren'] }],
          ['For Femi: the poster of the film nobody else liked', { people: ['femi'] }],
          ['For Ottilie: a really good key ring', { people: ['ottilie'], again: ['key ring for O.'] }],
          ['Seeds from our garden, in folded paper', {}],
        ],
      },
      {
        key: 'party', title: 'Surprise evening for Wren', project: true, type: 'task', when: { period: 'now' }, due: 32,
        items: [
          ['Find an evening on which everybody can', { done: 3, people: ['femi', 'ilse'] }],
          ['Invent a reason why Wren has to come round', { when: { week: 3 } }],
          ['Hide the lanterns in the cellar', { when: { week: 2 } }],
          ['The evening itself', { type: 'date', fields: { date: 31 } }],
        ],
      },
      {
        title: 'To make', type: 'task',
        items: [
          ['Print the calendar with everybody’s photographs', { done: 9 }],
          ['Bind the notebook', { when: { month: 1 }, steps: ['x Fold the sheets', 'Sew them', 'Cover'] }],
          ['Jam labels with little drawings', { done: 40 }],
          ['Knit the second glove', { when: { month: -1 }, slips: 3 }],
        ],
      },
    ],
  },
  {
    key: 'allotment', title: 'The old allotment', kind: 'area', made: 410, archived: 66,
    body: 'Given back when the garden got its beds. Kept for the notes.',
    topics: [
      {
        title: 'Handing it back', project: true, type: 'task', done: 70,
        items: [['Empty the hut', { done: 92 }], ['Take down the fence', { done: 88 }], ['Hand over the key', { done: 70 }], ['Tell the waiting list', { done: 74 }]],
      },
      {
        title: 'What grew there', type: 'fact',
        items: [
          ['Pumpkins loved the corner by the tap', {}],
          ['Clay from 40 cm down', { fields: { value: '40 cm' } }],
          ['Rhubarb by the hut was there before anybody', {}],
          ['“It is only a weed if you are in a hurry.”', { type: 'keepsake', fields: { saidBy: 'Desmond', saidOn: -300 } }],
        ],
      },
    ],
  },
];

/** What is still in the Inbox, oldest first. Some are close to something above, so placing them finds it. */
export const INBOX: readonly { readonly text: string; readonly days: number; readonly private?: true; readonly agent?: true }[] = [
  { days: 11, text: 'start the tomato seeds indoors' },
  { days: 10, text: 'ask Ottilie if there is a second key for the back room' },
  { days: 9, text: 'kitchen tap drips again' },
  {
    days: 8,
    text: 'The hallway shelves could turn the corner and go on over the kitchen door. It would take one more bracket and a board of about 90 cm, and then the cookbooks would finally have a place that is not the windowsill. Look whether the door still opens all the way before getting excited.',
  },
  { days: 7, text: 'Things to ask at the garden center:\n- does the raised bed need a liner\n- how deep should the gravel be\n- is larch really all right without oil\n- something for the pond that is not plastic' },
  { days: 6, text: 'the thing Bashir said about soldering: heat the wire, not the solder' },
  { days: 5, text: 'do not tell Wren about the lanterns!!', private: true },
  { days: 4, text: 'hose splitter' },
  {
    days: 4,
    text: 'Paper idea, maybe for the introduction: a miller has two clocks, the one on the tower and the one in the sky, and they disagree by fifty minutes a day. Everything in the mill books that looks like laziness or like zeal is that disagreement. Find out whether anybody has said this already, and if so, who, and quote them nicely.',
  },
  { days: 3, text: 'new bell for the bike' },
  { days: 2, text: 'film: the one with the lift, 1950s?, black and white' },
  { days: 2, text: 'The tide table notes mention a ferry timetable for the estuary that ends in September. It may matter for the coast path.', agent: true },
  { days: 1, text: 'shed roof' },
  { days: 1, text: 'is there a word for the light just before snow' },
  { days: 0, text: 'soup pot → ask the choir next door, they have a huge one' },
];
