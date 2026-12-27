# Email image fallback

The importer first uses the product's email image or Amazon product metadata. If no usable image remains, it checks existing submissions for the exact same ASIN. It never borrows an adjacent product's image. A missing image still causes pending review.

An optional authorized image service can cover ASINs not already stored. Configure `EMAIL_IMAGE_RESOLVER_URL` and `EMAIL_IMAGE_RESOLVER_TOKEN` in the isolated test site's environment. The HTTPS endpoint receives a GET with an `asin` query parameter and Bearer authorization. Return JSON with `asin` and `imageUrl` from an authorized product data source. The ASIN must match and the URL must point to an Amazon image CDN. The importer checks the CDN response content type. Redirects and errors are rejected.

No resolver is provisioned by this change. Without one, new ASINs whose images cannot be obtained remain pending. Keep tokens in environment secrets. Test with a separate preview site before any production deployment.

Run `node --test tests/*.test.mjs` for the isolated tests.
