'use strict';
// A ProductGroup's products are its variants (12-05: On's 2,000 product pages were each one ProductGroup in @graph and
// read as nothing). Each variant is a product; the group's name, brand, description and url fill what it leaves out.
const assert = require('assert');
const jsonld = require('../server/adapters/jsonld');

const page = (data) => `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(data)}</script></head><body></body></html>`;
const group = {
    '@context': 'https://schema.org',
    '@graph': [{
        '@context': 'https://schema.org', '@type': 'ProductGroup', name: "Women's Cloudaway 2", productGroupID: '3WE3008',
        description: 'A grippy, water-repellent hybrid adventure shoe.', url: 'https://www.on.com/en-us/products/cloudaway-2-3we3008/womens',
        brand: { '@type': 'Brand', name: 'On' }, variesBy: ['https://schema.org/color'],
        hasVariant: [
            { '@type': 'Product', sku: '3WE30080106', name: "Women's Cloudaway 2 Black | Eclipse", color: 'Black | Eclipse',
                offers: { '@type': 'Offer', url: 'https://www.on.com/en-us/products/cloudaway-2-3we3008/womens/black-eclipse-shoes-3WE30080106', price: 160, priceCurrency: 'USD', availability: 'https://schema.org/InStock' } },
            { '@type': 'Product', sku: '3WE30083247', color: 'Rock | Ivory',
                offers: { '@type': 'Offer', price: '129.99', priceCurrency: 'USD', availability: 'https://schema.org/OutOfStock' } },
            { '@type': 'Thing', name: 'not a product' },
        ],
    }, { '@type': 'BreadcrumbList', itemListElement: [] }],
};

const out = jsonld.parse(page(group), { url: 'https://www.on.com/en-us/products/cloudaway-2-3we3008/womens/rock-ivory-shoes-3WE30083247' });
const products = out.items.filter((i) => i.kind === 'product');
assert.strictEqual(products.length, 2, JSON.stringify(out.items.map((i) => i.title)));
const [black, rock] = products;
assert.strictEqual(black.fields.sku, '3WE30080106');
assert.strictEqual(black.fields.brand, 'On', 'the group\'s brand');
assert.strictEqual(black.fields.product_group_id, '3WE3008');
assert.strictEqual(black.canonical_url, 'https://www.on.com/en-us/products/cloudaway-2-3we3008/womens/black-eclipse-shoes-3WE30080106', 'the variant\'s own offer url');
assert.strictEqual(black.summary, 'A grippy, water-repellent hybrid adventure shoe.', 'the group\'s description');
assert.strictEqual(black.fields.offers[0].currency, 'USD');
assert.strictEqual(rock.title, "Women's Cloudaway 2", 'a variant without a name takes the group\'s');
assert.notStrictEqual(black.identity, rock.identity);
assert.strictEqual(jsonld.PARSER_VERSION, 'jsonld@3');

// A plain Product page reads as before.
const plain = jsonld.parse(page({ '@type': 'Product', name: 'Lamp', sku: 'L-1', offers: { '@type': 'Offer', price: '19.99', priceCurrency: 'USD' } }), { url: 'https://shop.example/lamp' });
assert.strictEqual(plain.items.length, 1);
assert.strictEqual(plain.items[0].fields.product_group_id, undefined);
console.log('jsonld product group: each variant is a product, with the group filling what it leaves out');
