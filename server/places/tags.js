'use strict';
/**
 * Which OpenStreetMap objects the places index keeps: what Fun, Food, Tours and the Tools maps ask for, and nothing else (the planet has ten billion
 * objects; this is one in a few hundred). A new kind on one of those sites is a new line here and is there after the next build; until then its
 * statement is answered as `skipped` (server/places/store.js).
 *
 * KEEP[key] = { value: rule }. The rule says which of them are worth keeping:
 *   1            all
 *   'name'       the ones with a name (a garden without one is somebody's garden)
 *   'big'        the ones with a name, or at least 300 m across (a wood to walk in, not a row of trees)
 *   (tags) => …  its own test
 * Every key here can be looked up; any other tag of a kept object is still there to filter on.
 */
const all = (...values) => Object.fromEntries(values.map((v) => [v, 1]));
const rule = (r, ...values) => Object.fromEntries(values.map((v) => [v, r]));
const VENDING = /condom|needle|syringe|naloxone|narcan/;

const KEEP = {
    amenity: {
        ...all('arts_centre', 'bar', 'boat_rental', 'bus_station', 'cafe', 'casino', 'cinema', 'clinic', 'community_centre', 'device_charging_station', 'drinking_water',
            'drug_consumption', 'fast_food', 'food_bank', 'food_court', 'food_sharing', 'freeshop', 'give_box', 'hospital', 'ice_cream', 'laundry', 'library', 'loading_dock', 'marketplace',
            'needle_exchange', 'pharmacy', 'place_of_worship', 'planetarium', 'post_office', 'power_supply', 'pub', 'public_bath', 'public_bookcase', 'recycling',
            'rest_area', 'restaurant', 'sanitary_dump_station', 'shelter', 'shower', 'social_facility', 'syringe_exchange', 'theatre', 'toilets', 'water_point'),
        fuel: (t) => /24/.test(t.opening_hours || ''),
        parking: (t) => (t.fee === 'no' && t.access !== 'private') || t.parking === 'multi-storey',
        vending_machine: (t) => VENDING.test(t.vending || ''),
    },
    shop: all('bakery', 'charity', 'convenience', 'department_store', 'frozen_food', 'greengrocer', 'grocery', 'laundry', 'second_hand', 'supermarket', 'variety_store', 'wholesale'),
    tourism: all('alpine_hut', 'aquarium', 'artwork', 'attraction', 'camp_pitch', 'camp_site', 'caravan_site', 'gallery', 'hostel', 'museum', 'picnic_site', 'theme_park', 'viewpoint', 'wilderness_hut', 'zoo'),
    leisure: {
        ...all('amusement_arcade', 'bandstand', 'bathing_place', 'beach_resort', 'bowling_alley', 'fishing', 'fitness_centre', 'miniature_golf', 'nature_reserve', 'park', 'playground', 'slipway',
            'sports_centre', 'swimming_area', 'water_park'),
        garden: 'name',
        outdoor_seating: (t) => t.covered === 'yes' || t.weather_protection === 'yes',
    },
    natural: { ...all('beach', 'cave_entrance', 'hot_spring', 'spring'), ...rule('big', 'grassland', 'heath', 'scrub', 'water', 'wetland', 'wood') },
    landuse: { forest: 'big', meadow: 'name' },
    boundary: all('forest', 'national_park', 'protected_area'),
    waterway: { ...all('dam', 'rapids', 'riverbank', 'waterfall'), ...rule('name', 'canal', 'river', 'stream') },
    man_made: {
        ...all('bridge', 'canopy', 'drinking_fountain', 'pier', 'tunnel'),
        water_tap: (t) => t.drinking_water !== 'no',
        water_well: (t) => t.drinking_water === 'yes',
    },
    bridge: { ...all('aqueduct', 'boardwalk', 'cantilever', 'covered', 'low_water_crossing', 'movable', 'trestle', 'viaduct'), yes: (t) => !!(t.highway || t.railway) },
    building: all('gazebo', 'grandstand', 'pavilion', 'roof'),
    covered: { ...all('arcade', 'colonnade'), yes: (t) => !!(t.highway || t.public_transport || t.railway), partial: (t) => !!t.highway },
    tunnel: all('building_passage'),
    railway: { platform: (t) => t.covered === 'yes' || t.shelter === 'yes' },
    public_transport: { station: 1, platform: (t) => t.covered === 'yes' },
    highway: all('rest_area'),
    ford: { '*': 1 },
    social_facility: { '*': 1 },
    healthcare: all('clinic', 'counselling', 'drug_consumption', 'hiv_testing', 'rehabilitation', 'sexual_health'),
    'healthcare:speciality': all('harm_reduction'),
    internet_access: { wlan: (t) => t['internet_access:fee'] === 'no' },
};

/** Metres across from which an unnamed wood or lake is worth a visit. */
const BIG_M = 300;
/** Tags nobody asks for: who imported it and from where. They are a third of the file. */
const DROP = /^(tiger|gnis|nhd|source|created_by|note|fixme|FIXME|import|attribution|ref:|old_name|is_in|odbl|KSJ2|yh|canvec|CLC|geobase|lbcs|massgis|addr:(?!housenumber$|street$|city$|state$|postcode$|full$|country$))/i;

/** What a kept object is looked up by, as [key, value] pairs; empty when it is not kept. `acrossM`: its size in metres, 0 for a point. */
function classes(tags, acrossM = 0) {
    const out = [];
    for (const key of Object.keys(KEEP)) {
        const value = tags[key];
        if (value === undefined || value === 'no') continue;
        const r = Object.hasOwn(KEEP[key], value) ? KEEP[key][value] : KEEP[key]['*'];
        if (!r) continue;
        if (r === 1 || (r === 'name' ? !!tags.name : r === 'big' ? !!tags.name || acrossM >= BIG_M : r(tags))) out.push([key, value]);
    }
    return out;
}

/** The tags worth storing. */
function slim(tags) {
    const out = {};
    for (const [k, v] of Object.entries(tags)) if (!DROP.test(k)) out[k] = v;
    return out;
}

/** The same choice for `osmium tags-filter`, which reads the big file: keys and values only, the rules come after it. */
const filters = () => Object.entries(KEEP).map(([key, values]) => (values['*'] ? `nwr/${key}` : `nwr/${key}=${Object.keys(values).join(',')}`));

module.exports = { KEEP, BIG_M, classes, slim, filters };
