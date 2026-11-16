// Small-catalogue hybrid recommender. TF-IDF learns product content from the
// current catalogue; customer and peer behaviour adjusts the ranking.
const WEIGHTS = { view: 1, add_to_cart: 3, purchase: 6 };
const FEATURE_NAMES = require('./recommendationFeatures.json');

const tokens = product => `${product.name || ''} ${product.category || ''} ${product.description || ''}`
  .toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

const buildVectors = products => {
  const documents = products.map(tokens);
  const documentFrequency = new Map();
  for (const words of documents) {
    for (const word of new Set(words)) documentFrequency.set(word, (documentFrequency.get(word) || 0) + 1);
  }
  return documents.map(words => {
    const vector = new Map();
    for (const word of words) vector.set(word, (vector.get(word) || 0) + 1);
    let magnitude = 0;
    for (const [word, count] of vector) {
      const weight = (1 + Math.log(count)) * (1 + Math.log((products.length + 1) / ((documentFrequency.get(word) || 0) + 1)));
      vector.set(word, weight);
      magnitude += weight * weight;
    }
    const length = Math.sqrt(magnitude) || 1;
    for (const [word, weight] of vector) vector.set(word, weight / length);
    return vector;
  });
};

const similarity = (left, right) => {
  if (!left || !right) return 0;
  let score = 0;
  for (const [word, weight] of left) score += weight * (right.get(word) || 0);
  return score;
};

const normalize = (value, maximum) => maximum > 0 ? value / maximum : 0;

function rankProducts({ products, historyProducts = [], interactions = [], customerId, customerCity = '', limit = 10, excludeId, withScores = false }) {
  const catalogue = [...products, ...historyProducts.filter(product => !products.some(candidate => String(candidate._id) === String(product._id)))];
  const vectors = buildVectors(catalogue);
  const index = new Map(catalogue.map((product, position) => [String(product._id), position]));
  const categories = new Set();
  const interestVectors = [];
  const searchedIds = new Set();
  const searches = interactions.filter(event => String(event.customer) === String(customerId) && event.interactionType === 'search' && event.searchQuery);
  const stopWords = new Set(['a', 'an', 'the', 'for', 'of', 'and', 'in', 'to', 'buy', 'product', 'products']);
  for (const event of searches) {
    const words = tokens({ name: event.searchQuery }).filter(word => !stopWords.has(word));
    if (!words.length) continue;
    for (const product of catalogue) {
      const text = new Set(tokens(product));
      if (words.every(word => text.has(word))) {
        searchedIds.add(String(product._id));
        if (product.category?.trim()) categories.add(product.category.trim().toLowerCase());
      }
    }
  }
  const customerEvents = interactions.filter(event => String(event.customer) === String(customerId) && WEIGHTS[event.interactionType]);
  const seen = new Map();
  const purchased = new Set();
  const recentCartInterest = new Map();
  const profile = new Map();
  const now = Date.now();

  for (const event of customerEvents) {
    const id = String(event.product);
    const position = index.get(id);
    if (position === undefined) continue;
    interestVectors.push(vectors[position]);
    if (catalogue[position].category?.trim()) categories.add(catalogue[position].category.trim().toLowerCase());
    const ageDays = Math.max(0, (now - new Date(event.createdAt).getTime()) / 86400000);
    const weight = WEIGHTS[event.interactionType] * Math.exp(-ageDays / 45);
    if (event.interactionType === 'add_to_cart' && ageDays <= 7) {
      recentCartInterest.set(id, (recentCartInterest.get(id) || 0) + Math.exp(-ageDays / 7));
    }
    seen.set(id, (seen.get(id) || 0) + weight);
    if (event.interactionType === 'purchase') purchased.add(id);
    for (const [word, value] of vectors[position]) profile.set(word, (profile.get(word) || 0) + value * weight);
  }
  for (const id of searchedIds) {
    const vector = vectors[index.get(id)];
    interestVectors.push(vector);
    for (const [word, value] of vector) profile.set(word, (profile.get(word) || 0) + value * 2);
  }
  const profileLength = Math.sqrt([...profile.values()].reduce((sum, value) => sum + value * value, 0)) || 1;
  for (const [word, value] of profile) profile.set(word, value / profileLength);

  // Find peers through products they interacted with, then score their other products.
  const peerEvents = new Map();
  const popularity = new Map();
  for (const event of interactions) {
    const id = String(event.product);
    if (!index.has(id) || !WEIGHTS[event.interactionType]) continue;
    popularity.set(id, (popularity.get(id) || 0) + WEIGHTS[event.interactionType]);
    if (String(event.customer) === String(customerId)) continue;
    const peerId = String(event.customer);
    if (!peerEvents.has(peerId)) peerEvents.set(peerId, new Map());
    const peer = peerEvents.get(peerId);
    peer.set(id, (peer.get(id) || 0) + WEIGHTS[event.interactionType]);
  }
  const collaborative = new Map();
  for (const peer of peerEvents.values()) {
    const overlap = [...seen].reduce((sum, [id, weight]) => sum + Math.min(weight, peer.get(id) || 0), 0);
    if (!overlap) continue;
    for (const [id, weight] of peer) {
      if (!seen.has(id)) collaborative.set(id, (collaborative.get(id) || 0) + overlap * weight);
    }
  }
  const maxCollaborative = Math.max(0, ...collaborative.values());
  const maxPopularity = Math.max(0, ...popularity.values());
  const hasHistory = seen.size > 0 || searches.length > 0;
  const available = products.filter(product => String(product._id) !== String(excludeId || ''));
  const related = hasHistory ? available.filter(product => {
    const id = String(product._id);
    return seen.has(id) || searchedIds.has(id) || categories.has(product.category?.trim().toLowerCase()) ||
      interestVectors.some(vector => similarity(vector, vectors[index.get(id)]) >= 0.2);
  }) : available;
  const unseen = related.filter(product => !purchased.has(String(product._id)));
  const candidates = unseen.length ? unseen : related;

  return candidates.map(product => {
    const id = String(product._id);
    const content = similarity(profile, vectors[index.get(id)]);
    const collaborativeScore = normalize(collaborative.get(id) || 0, maxCollaborative);
    const popular = normalize(popularity.get(id) || 0, maxPopularity);
    const local = customerCity && product.business?.city?.toLowerCase() === customerCity.toLowerCase() ? 1 : 0;
    const fresh = Math.exp(-Math.max(0, (now - new Date(product.createdAt || now).getTime()) / 86400000) / 90);
    const features = [
      content, collaborativeScore, popular, local, fresh,
      Math.log1p(Math.max(0, Number(product.price) || 0)),
      Math.log1p(Math.max(0, Number(product.stockQty) || 0)),
      Math.log1p(seen.get(id) || 0),
    ];
    const score = hasHistory
      ? 0.55 * content + 0.25 * collaborativeScore + 0.12 * popular + 0.05 * local + 0.03 * fresh
      : 0.65 * popular + 0.2 * local + 0.15 * fresh;
    return { product, score, features, recentCartInterest: recentCartInterest.get(id) || 0 };
  }).sort((a, b) => Number(b.recentCartInterest > 0) - Number(a.recentCartInterest > 0) ||
    b.recentCartInterest - a.recentCartInterest || b.score - a.score || String(a.product._id).localeCompare(String(b.product._id)))
    .slice(0, limit).map(candidate => withScores ? candidate : candidate.product);
}

function similarProducts(products, source, limit = 5) {
  const catalogue = [...products, source];
  const vectors = buildVectors(catalogue);
  const sourceVector = vectors[vectors.length - 1];
  return products.map((product, index) => ({ product, score: similarity(vectors[index], sourceVector) }))
    .filter(({ product }) => String(product._id) !== String(source._id))
    .sort((a, b) => b.score - a.score || String(a.product._id).localeCompare(String(b.product._id)))
    .slice(0, limit).map(({ product }) => product);
}

module.exports = { rankProducts, similarProducts, FEATURE_NAMES };
