require('dotenv').config();
const { Pool } = require("pg");
const cloudinary = require("cloudinary").v2;
const axios = require("axios");

// Configure Cloudinary
cloudinary.config({
  cloud_name: (process.env.CLOUDINARY_CLOUD_NAME || "").trim(),
  api_key: (process.env.CLOUDINARY_API_KEY || "").trim(),
  api_secret: (process.env.CLOUDINARY_API_SECRET || "").trim(),
});

const pool = new Pool({
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  host: process.env.PGHOST,
  port: process.env.PGPORT,
  database: process.env.PGDATABASE,
  max: 30,
});

let productTypeCache = {
  data: null,
  timestamp: 0,
};

async function getCachedProductTypes() {
  const now = Date.now();
  if (!productTypeCache.data || now - productTypeCache.timestamp > 300000) {
    const client = await pool.connect();
    try {
      const result = await client.query("SELECT product_type FROM public.products");
      productTypeCache = {
        data: result.rows.map((r) => r.product_type),
        timestamp: now,
      };
    } finally {
      client.release();
    }
  }
  return productTypeCache.data;
}

exports.addProduct = async (req, res) => {
  const client = await pool.connect();
  try {
    const { serial_number, productname, price, per, discount, product_type, description = "" } = req.body;
    const existingImages = req.body.existingImages ? JSON.parse(req.body.existingImages) : [];
    const files = req.files || [];

    if (!serial_number || !productname || !price || !per || !discount || !product_type) {
      return res.status(400).json({ message: "All required fields must be provided" });
    }

    // Serial numbers may be alphanumeric (e.g. "SN-14A", "AB102"). Trim whitespace
    // so visually-identical values aren't treated as distinct products.
    const trimmedSerial = String(serial_number).trim();
    if (!trimmedSerial) {
      return res.status(400).json({ message: "Serial number cannot be empty" });
    }

    if (!["pieces", "box", "pkt"].includes(per)) {
      return res.status(400).json({ message: "Valid per value (pieces, box, or pkt) is required" });
    }

    const priceNum = Number.parseFloat(price);
    const discountNum = Number.parseFloat(discount);
    if (isNaN(priceNum) || priceNum < 0) {
      return res.status(400).json({ message: "Price must be a valid positive number" });
    }
    if (isNaN(discountNum) || discountNum < 0 || discountNum > 100) {
      return res.status(400).json({ message: "Discount must be between 0 and 100%" });
    }

    // Get Cloudinary URLs from uploaded files
    const finalImages = [
      ...existingImages,
      ...files.map((file) => file.path), // `file.path` is the Cloudinary URL
    ];

    const tableName = product_type.toLowerCase().replace(/\s+/g, "_");
    const cachedTypes = await getCachedProductTypes();

    if (!cachedTypes.includes(product_type)) {
      await client.query("INSERT INTO public.products (product_type) VALUES ($1)", [product_type]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.${tableName} (
          id SERIAL PRIMARY KEY,
          serial_number VARCHAR(50) NOT NULL,
          productname VARCHAR(100) NOT NULL,
          price NUMERIC(10,2) NOT NULL,
          per VARCHAR(10) NOT NULL CHECK (per IN ('pieces', 'box', 'pkt')),
          discount NUMERIC(5,2) NOT NULL,
          image TEXT,
          description TEXT,
          status VARCHAR(10) NOT NULL DEFAULT 'off' CHECK (status IN ('on', 'off')),
          fast_running BOOLEAN DEFAULT false,
          is_free BOOLEAN DEFAULT false
        )
      `);
      // Ensure is_free column exists on older tables (safe migration)
      await client.query(`ALTER TABLE IF EXISTS public.${tableName} ADD COLUMN IF NOT EXISTS is_free BOOLEAN DEFAULT false`);
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_serial_number_${tableName} ON public.${tableName}(serial_number)`
      );
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_productname_${tableName} ON public.${tableName}(productname)`
      );
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_id_${tableName} ON public.${tableName}(id)`
      );

      productTypeCache.data = [...(productTypeCache.data || []), product_type];
      productTypeCache.timestamp = Date.now();
    }

    const duplicateCheck = await client.query(
      `SELECT id FROM public.${tableName} WHERE serial_number = $1 OR productname = $2`,
      [trimmedSerial, productname]
    );

    if (duplicateCheck.rows.length > 0) {
      return res.status(400).json({ message: "Product already exists" });
    }

    const insertQuery = `
      INSERT INTO public.${tableName}
      (serial_number, productname, price, per, discount, image, status, description)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id
    `;

    const values = [
      trimmedSerial,
      productname,
      priceNum,
      per,
      discountNum,
      finalImages.length > 0 ? JSON.stringify(finalImages) : null,
      "off",
      description,
    ];

    const result = await client.query(insertQuery, values);
    res.status(201).json({ message: "Product saved successfully", id: result.rows[0].id });
  } catch (err) {
    console.error("Error in addProduct:", err);
    res.status(500).json({ message: "Failed to save product", error: err.message });
  } finally {
    client.release();
  }
};

exports.updateProduct = async (req, res) => {
  const client = await pool.connect();
  try {
    const { tableName, id } = req.params;
    const { serial_number, productname, price, per, discount, status, description = "", existingImages } = req.body;
    const files = req.files || [];

    if (!serial_number || !productname || !price || !per || !discount) {
      return res.status(400).json({ message: "All required fields must be provided" });
    }

    const trimmedSerial = String(serial_number).trim();
    if (!trimmedSerial) {
      return res.status(400).json({ message: "Serial number cannot be empty" });
    }

    if (!["pieces", "box", "pkt"].includes(per)) {
      return res.status(400).json({ message: "Valid per value (pieces, box, or pkt) is required" });
    }

    const priceNum = Number.parseFloat(price);
    const discountNum = Number.parseFloat(discount);
    if (isNaN(priceNum) || priceNum < 0) {
      return res.status(400).json({ message: "Price must be a valid positive number" });
    }
    if (isNaN(discountNum) || discountNum < 0 || discountNum > 100) {
      return res.status(400).json({ message: "Discount must be between 0 and 100%" });
    }

    let finalImages = [];
    if (existingImages) {
      try {
        finalImages = typeof existingImages === "string" ? JSON.parse(existingImages) : existingImages;
      } catch (e) {
        console.error("Error parsing existing images:", e);
        finalImages = [];
      }
    }

    // Add new Cloudinary URLs from uploaded files
    if (files.length > 0) {
      finalImages = [...finalImages, ...files.map((file) => file.path)];
    }

    // Delete removed images from Cloudinary
    const currentProduct = await client.query(`SELECT image FROM public.${tableName} WHERE id = $1`, [id]);
    if (currentProduct.rows.length > 0 && currentProduct.rows[0].image) {
      const currentImages = JSON.parse(currentProduct.rows[0].image) || [];
      const imagesToDelete = currentImages.filter((url) => !finalImages.includes(url));
      for (const url of imagesToDelete) {
        const publicId = url.match(/\/mnc_products\/(.+?)\./)?.[1];
        if (publicId) {
          await cloudinary.uploader.destroy(`mnc_products/${publicId}`, {
            resource_type: url.includes("/video/") ? "video" : "image",
          });
        }
      }
    }

    let query = `
      UPDATE public.${tableName}
      SET serial_number = $1, productname = $2, price = $3, per = $4, discount = $5
    `;

    const values = [trimmedSerial, productname, priceNum, per, discountNum];

    let paramIndex = 6;

    query += `, image = $${paramIndex}`;
    values.push(finalImages.length > 0 ? JSON.stringify(finalImages) : null);
    paramIndex++;

    query += `, description = $${paramIndex}`;
    values.push(description);
    paramIndex++;

    if (status && ["on", "off"].includes(status)) {
      query += `, status = $${paramIndex}`;
      values.push(status);
      paramIndex++;
    }

    query += ` WHERE id = $${paramIndex} RETURNING id`;
    values.push(id);

    const result = await client.query(query, values);

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    res.status(200).json({ message: "Product updated successfully" });
  } catch (err) {
    console.error("Error in updateProduct:", err);
    res.status(500).json({ message: "Failed to update product", error: err.message });
  } finally {
    client.release();
  }
};

exports.getProducts = async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;
    const productTypes = await getCachedProductTypes();

    // Deduplicate product types
    const uniqueProductTypes = [...new Set(productTypes)];

    const productQueries = uniqueProductTypes.map(async (productType) => {
      const tableName = productType.toLowerCase().replace(/\s+/g, "_");
      const client = await pool.connect();
      try {
        const result = await client.query(
          `
          SELECT id, serial_number, productname, price, per, discount, status, fast_running, is_free, description, image
          FROM public.${tableName}
          ORDER BY id
          LIMIT $1 OFFSET $2
        `,
          [limit, offset]
        );

        return result.rows.map((row) => ({
          id: row.id,
          product_type: productType,
          serial_number: row.serial_number,
          productname: row.productname,
          price: row.price,
          per: row.per,
          discount: row.discount,
          image: row.image,
          status: row.status,
          fast_running: row.fast_running,
          is_free: row.is_free,
          description: row.description || "",
        }));
      } finally {
        client.release();
      }
    });

    const allProducts = (await Promise.all(productQueries)).flat();

    // Optional: Further deduplicate by unique key (e.g., id + product_type)
    const seen = new Set();
    const uniqueProducts = allProducts.filter(product => {
      const key = `${product.product_type}-${product.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    res.status(200).json({
      data: uniqueProducts,
      page: Number.parseInt(page),
      limit: Number.parseInt(limit),
      total: uniqueProducts.length,
    });
  } catch (err) {
    console.error("Error in getProducts:", err);
    res.status(500).json({ message: "Failed to fetch products", error: err.message });
  }
};

exports.addProductType = async (req, res) => {
  try {
    const { product_type } = req.body;
    if (!product_type) {
      return res.status(400).json({ message: "Product type is required" });
    }

    const formattedProductType = product_type.toLowerCase().replace(/\s+/g, "_");
    const typeCheck = await pool.query("SELECT product_type FROM public.products WHERE product_type = $1", [
      formattedProductType,
    ]);

    if (typeCheck.rows.length > 0) {
      return res.status(400).json({ message: "Product type already exists" });
    }

    await pool.query("INSERT INTO public.products (product_type) VALUES ($1)", [formattedProductType]);

    const tableName = formattedProductType;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.${tableName} (
        id SERIAL PRIMARY KEY,
        serial_number VARCHAR(50) NOT NULL,
        productname VARCHAR(100) NOT NULL,
        price NUMERIC(10,2) NOT NULL,
        per VARCHAR(10) NOT NULL CHECK (per IN ('pieces', 'box', 'pkt')),
        discount NUMERIC(5,2) NOT NULL,
        image TEXT,
        description TEXT,
        status VARCHAR(10) NOT NULL DEFAULT 'off' CHECK (status IN ('on', 'off')),
        fast_running BOOLEAN DEFAULT false,
        is_free BOOLEAN DEFAULT false
      )
    `);
    // Ensure is_free column exists on older tables (safe migration)
    await pool.query(`ALTER TABLE IF EXISTS public.${tableName} ADD COLUMN IF NOT EXISTS is_free BOOLEAN DEFAULT false`);

    productTypeCache.data = [...(productTypeCache.data || []), formattedProductType];
    productTypeCache.timestamp = Date.now();

    res.status(201).json({ message: "Product type created successfully" });
  } catch (err) {
    console.error("Error in addProductType:", err);
    res.status(500).json({ message: "Failed to create product type", error: err.message });
  }
};

exports.getProductTypes = async (req, res) => {
  try {
    const result = await pool.query("SELECT product_type FROM public.products");
    res.status(200).json(result.rows);
  } catch (err) {
    console.error("Error in getProductTypes:", err);
    res.status(500).json({ message: "Failed to fetch product types", error: err.message });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    const { tableName, id } = req.params;
    const result = await pool.query(`SELECT image FROM public.${tableName} WHERE id = $1`, [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    // Delete images from Cloudinary
    if (result.rows[0].image) {
      const images = JSON.parse(result.rows[0].image) || [];
      for (const url of images) {
        const publicId = url.match(/\/mnc_products\/(.+?)\./)?.[1];
        if (publicId) {
          await cloudinary.uploader.destroy(`mnc_products/${publicId}`, {
            resource_type: url.includes("/video/") ? "video" : "image",
          });
        }
      }
    }

    const query = `DELETE FROM public.${tableName} WHERE id = $1 RETURNING id`;
    const deleteResult = await pool.query(query, [id]);

    if (deleteResult.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    res.status(200).json({ message: "Product deleted successfully" });
  } catch (err) {
    console.error("Error in deleteProduct:", err);
    res.status(500).json({ message: "Failed to delete product", error: err.message });
  }
};

exports.deleteProductType = async (req, res) => {
  const client = await pool.connect();
  try {
    const { productType } = req.params;
    const formattedProductType = productType.toLowerCase().replace(/\s+/g, "_");

    const typeCheck = await client.query("SELECT product_type FROM public.products WHERE product_type = $1", [
      formattedProductType,
    ]);

    if (typeCheck.rows.length === 0) {
      return res.status(404).json({ message: "Product type not found" });
    }

    await client.query("BEGIN");

    const tableName = formattedProductType;
    // Delete all images associated with products in this table
    const products = await client.query(`SELECT image FROM public.${tableName}`);
    for (const product of products.rows) {
      if (product.image) {
        const images = JSON.parse(product.image) || [];
        for (const url of images) {
          const publicId = url.match(/\/mnc_products\/(.+?)\./)?.[1];
          if (publicId) {
            await cloudinary.uploader.destroy(`mnc_products/${publicId}`, {
              resource_type: url.includes("/video/") ? "video" : "image",
            });
          }
        }
      }
    }

    await client.query(`DELETE FROM public.${tableName}`);
    await client.query(`DROP TABLE IF EXISTS public.${tableName}`);
    await client.query("DELETE FROM public.products WHERE product_type = $1", [formattedProductType]);

    productTypeCache.data = (productTypeCache.data || []).filter((type) => type !== formattedProductType);
    productTypeCache.timestamp = Date.now();

    await client.query("COMMIT");
    res.status(200).json({ message: "Product type deleted successfully" });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error in deleteProductType:", err);
    res.status(500).json({ message: "Failed to delete product type", error: err.message });
  } finally {
    client.release();
  }
};

exports.toggleFastRunning = async (req, res) => {
  try {
    const { tableName, id } = req.params;
    const result = await pool.query(`SELECT fast_running FROM public.${tableName} WHERE id = $1`, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    const current = result.rows[0].fast_running;
    const updated = !current;

    await pool.query(`UPDATE public.${tableName} SET fast_running = $1 WHERE id = $2`, [updated, id]);

    res.status(200).json({ message: "Fast running status updated", fast_running: updated });
  } catch (err) {
    console.error("Error in toggleFastRunning:", err);
    res.status(500).json({ message: "Failed to update fast running status", error: err.message });
  }
};

exports.toggleProductStatus = async (req, res) => {
  try {
    const { tableName, id } = req.params;
    const currentStatusQuery = `SELECT status FROM public.${tableName} WHERE id = $1`;
    const currentStatusResult = await pool.query(currentStatusQuery, [id]);

    if (currentStatusResult.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    const currentStatus = currentStatusResult.rows[0].status;
    const newStatus = currentStatus === "on" ? "off" : "on";

    const updateQuery = `UPDATE public.${tableName} SET status = $1 WHERE id = $2 RETURNING id, status`;
    const updateResult = await pool.query(updateQuery, [newStatus, id]);

    if (updateResult.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    res.status(200).json({ message: "Status toggled successfully", status: newStatus });
  } catch (err) {
    console.error("Error in toggleProductStatus:", err);
    res.status(500).json({ message: "Failed to toggle status", error: err.message });
  }
};

exports.toggleFreeGift = async (req, res) => {
  try {
    const { tableName, id } = req.params;
    const result = await pool.query(`SELECT is_free FROM public.${tableName} WHERE id = $1`, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    const current = result.rows[0].is_free;
    const updated = !current;

    await pool.query(`UPDATE public.${tableName} SET is_free = $1 WHERE id = $2`, [updated, id]);

    res.status(200).json({ message: "Free gift status updated", is_free: updated });
  } catch (err) {
    console.error("Error in toggleFreeGift:", err);
    res.status(500).json({ message: "Failed to update free gift status", error: err.message });
  }
};

exports.getFreeProducts = async (req, res) => {
  try {
    const productTypesResult = await pool.query('SELECT DISTINCT product_type FROM public.products');
    const productTypes = productTypesResult.rows.map(r => r.product_type);
    let freeProducts = [];
    for (const productType of productTypes) {
      const tableName = productType.toLowerCase().replace(/\s+/g, '_');
      try {
        const result = await pool.query(
          `SELECT id, serial_number, productname, price, per, discount, image, $1 AS product_type, is_free
           FROM public.${tableName}
           WHERE (is_free = true OR is_free::text = 'true' OR is_free::text = 'on') AND (status IS NULL OR status = 'on' OR status::text = 'true')`,
          [productType]
        );
        freeProducts = freeProducts.concat(result.rows);
      } catch (e) { /* skip */ }
    }

    // Fallback: If no products have been toggled to free yet, pick sample active products as default gift candidates
    if (freeProducts.length === 0) {
      for (const productType of productTypes) {
        const tableName = productType.toLowerCase().replace(/\s+/g, '_');
        try {
          const result = await pool.query(
            `SELECT id, serial_number, productname, price, per, discount, image, $1 AS product_type, true AS is_free
             FROM public.${tableName}
             WHERE (status IS NULL OR status = 'on' OR status::text = 'true')
             LIMIT 1`,
            [productType]
          );
          freeProducts = freeProducts.concat(result.rows);
        } catch (e) { /* skip */ }
      }
    }

    res.status(200).json(freeProducts);
  } catch (err) {
    console.error('Error in getFreeProducts:', err);
    res.status(500).json({ message: 'Failed to fetch free products', error: err.message });
  }
};

exports.updateProductImages = async (req, res) => {
  const client = await pool.connect();
  try {
    const { tableName, id } = req.params;
    const { mode = "replace" } = req.body;
    const files = req.files || [];

    if (files.length === 0) {
      return res.status(400).json({ message: "No image files provided" });
    }

    const currentProduct = await client.query(`SELECT image FROM public.${tableName} WHERE id = $1`, [id]);
    if (currentProduct.rows.length === 0) {
      return res.status(404).json({ message: "Product not found" });
    }

    let existingImages = [];
    if (currentProduct.rows[0].image) {
      try {
        existingImages = typeof currentProduct.rows[0].image === "string"
          ? JSON.parse(currentProduct.rows[0].image)
          : currentProduct.rows[0].image;
      } catch (e) {
        existingImages = [];
      }
    }

    const newImageUrls = files.map((file) => file.path);
    let finalImages = [];

    if (mode === "append") {
      finalImages = [...existingImages, ...newImageUrls];
    } else {
      finalImages = newImageUrls;
      // If replacing, clean up old Cloudinary images
      for (const url of existingImages) {
        if (!url || typeof url !== "string") continue;
        const publicId = url.match(/\/mnc_products\/(.+?)\./)?.[1];
        if (publicId) {
          try {
            await cloudinary.uploader.destroy(`mnc_products/${publicId}`, {
              resource_type: url.includes("/video/") ? "video" : "image",
            });
          } catch (e) {
            console.warn("Failed to delete old image from Cloudinary:", e.message);
          }
        }
      }
    }

    await client.query(
      `UPDATE public.${tableName} SET image = $1 WHERE id = $2`,
      [finalImages.length > 0 ? JSON.stringify(finalImages) : null, id]
    );

    res.status(200).json({
      message: "Product images updated successfully",
      images: finalImages,
    });
  } catch (err) {
    console.error("Error in updateProductImages:", err);
    res.status(500).json({ message: "Failed to update product images", error: err.message });
  } finally {
    client.release();
  }
};

exports.migrateCloudinaryImages = async (req, res) => {
  const client = await pool.connect();
  try {
    const typesRes = await client.query('SELECT DISTINCT product_type FROM public.products');
    const productTypes = typesRes.rows.map((r) => r.product_type);
    let migratedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const errors = [];

    for (const pType of productTypes) {
      const tableName = pType.toLowerCase().replace(/\s+/g, '_');
      const tableExists = await client.query(
        "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1)",
        [tableName]
      );
      if (!tableExists.rows[0].exists) continue;

      const productsRes = await client.query(`SELECT id, serial_number, productname, image FROM public.${tableName}`);
      for (const prod of productsRes.rows) {
        if (!prod.image) continue;
        let images = [];
        try {
          images = typeof prod.image === 'string' ? JSON.parse(prod.image) : prod.image;
          if (!Array.isArray(images)) images = [prod.image];
        } catch {
          if (typeof prod.image === 'string' && prod.image.startsWith('http')) images = [prod.image];
          else continue;
        }

        let updated = false;
        const newImages = [];
        for (const oldUrl of images) {
          if (!oldUrl || typeof oldUrl !== 'string') continue;
          if (oldUrl.includes(`res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/`)) {
            skippedCount++;
            newImages.push(oldUrl);
            continue;
          }

          try {
            const isVideo = oldUrl.includes('/video/');
            const uploadResult = await cloudinary.uploader.upload(oldUrl, {
              folder: 'mnc_products',
              resource_type: isVideo ? 'video' : 'image',
            });
            newImages.push(uploadResult.secure_url);
            migratedCount++;
            updated = true;
          } catch (err) {
            failedCount++;
            newImages.push(oldUrl);
            errors.push({ serial: prod.serial_number, product: prod.productname, url: oldUrl, error: err.message });
          }
        }

        if (updated) {
          await client.query(`UPDATE public.${tableName} SET image = $1 WHERE id = $2`, [
            JSON.stringify(newImages),
            prod.id,
          ]);
        }
      }
    }

    res.status(200).json({
      message: 'Cloudinary migration completed',
      migratedCount,
      skippedCount,
      failedCount,
      errors,
    });
  } catch (err) {
    console.error('Migration error:', err);
    res.status(500).json({ message: 'Migration failed', error: err.message });
  } finally {
    client.release();
  }
};

// Lightweight CRC32 + ZIP builder (no external zip package required)
const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const buildZipBuffer = (entries) => {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDirSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
};

exports.exportImagesZip = async (req, res) => {
  const client = await pool.connect();
  try {
    const filterType = req.query.product_type && req.query.product_type !== 'all' ? req.query.product_type : null;
    const productTypes = filterType ? [filterType] : [...new Set(await getCachedProductTypes())];
    const filesToDownload = [];

    for (const pt of productTypes) {
      const tableName = pt.toLowerCase().replace(/\s+/g, '_');
      try {
        const result = await client.query(`SELECT serial_number, productname, image FROM public.${tableName}`);
        for (const row of result.rows) {
          if (!row.image) continue;
          let urls = [];
          try {
            urls = typeof row.image === 'string' ? JSON.parse(row.image) : row.image;
            if (!Array.isArray(urls)) urls = [row.image];
          } catch {
            if (typeof row.image === 'string' && row.image.startsWith('http')) urls = [row.image];
          }
          urls
            .filter((u) => typeof u === 'string' && u.startsWith('http') && !u.includes('/video/'))
            .forEach((url, idx) => {
              const extMatch = url.match(/\.(jpg|jpeg|png|webp|gif)(\?|$)/i);
              const ext = extMatch ? extMatch[1].toLowerCase() : 'jpg';
              const safeSerial = String(row.serial_number || 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
              const safeType = String(pt).replace(/[^a-zA-Z0-9_-]/g, '_');
              const suffix = urls.length > 1 ? `_${idx + 1}` : '';
              filesToDownload.push({
                name: `Product_Images/${safeType}/${safeSerial}${suffix}.${ext}`,
                url,
              });
            });
        }
      } catch (e) {
        console.warn(`Skipping ${tableName} during ZIP export:`, e.message);
      }
    }

    if (filesToDownload.length === 0) {
      return res.status(404).json({ message: 'No product images found to download.' });
    }

    const entries = [];
    const batchSize = 8;
    for (let i = 0; i < filesToDownload.length; i += batchSize) {
      const batch = filesToDownload.slice(i, i + batchSize);
      const downloaded = await Promise.allSettled(
        batch.map(async (item) => {
          const resp = await axios.get(item.url, { responseType: 'arraybuffer', timeout: 15000 });
          return { name: item.name, data: Buffer.from(resp.data) };
        })
      );
      downloaded.forEach((r) => {
        if (r.status === 'fulfilled') entries.push(r.value);
      });
    }

    const zipBuf = buildZipBuffer(entries);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="Product_Images.zip"');
    res.send(zipBuf);
  } catch (err) {
    console.error('ZIP export error:', err);
    res.status(500).json({ message: 'Failed to export images ZIP', error: err.message });
  } finally {
    client.release();
  }
};

