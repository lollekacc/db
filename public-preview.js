const previewRoutes = new Map([
  ['/api/laptops', 'GET'], ['/api/laptops/advice', 'POST'],
  ['/api/health', 'GET'], ['/api/featured-offers', 'GET'],
  ['/api/mobile/plans', 'GET'], ['/api/mobile/operator-offers', 'GET'],
  ['/api/broadband/offers', 'GET'], ['/api/featured-offers/cart-item', 'POST'],
  ['/api/mobile/cart-item', 'POST'], ['/api/broadband/cart-item', 'POST'],
  ['/api/offers/calculate', 'POST'], ['/api/offers/cart-item', 'POST'],
]);

const isPublicPreview = (environment = process.env) => environment.PUBLIC_PREVIEW !== 'false';
const previewAiRoutes = new Set(['/api/chat', '/api/voice/session']);
const previewAllows = (pathname, method, aiEnabled = false) =>
  previewRoutes.get(pathname) === method ||
  (aiEnabled && method === 'POST' && previewAiRoutes.has(pathname));

module.exports = { isPublicPreview, previewAllows };
