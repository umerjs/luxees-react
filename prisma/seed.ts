import "dotenv/config";
import { getPrisma, withTransaction } from "../api/_lib/prisma";

async function main() {
  const prisma = getPrisma();

  await withTransaction(async (tx) => {
    const categories = [
      {
        name: "Women",
        slug: "women",
        description: "Luxury womenswear and evening couture",
      },
      {
        name: "Men",
        slug: "men",
        description: "Tailored menswear and outerwear",
      },
      {
        name: "Accessories",
        slug: "accessories",
        description: "Silk scarves, leather goods, and fine accents",
      },
    ];

    for (const category of categories) {
      await tx.category.upsert({
        where: { slug: category.slug },
        update: {
          name: category.name,
          description: category.description,
          active: true,
        },
        create: {
          ...category,
          active: true,
        },
      });
    }

    const settings = [
      { key: "store_name", value: "LUXEES" },
      { key: "currency", value: "PKR" },
      { key: "free_shipping_threshold", value: "10000" },
      { key: "cod_enabled", value: "true" },
    ];

    for (const setting of settings) {
      await tx.storeSetting.upsert({
        where: { key: setting.key },
        update: { value: setting.value },
        create: setting,
      });
    }

    const existingStandard = await tx.shippingMethod.findFirst({
      where: { name: "Standard Delivery" },
    });
    if (!existingStandard) {
      await tx.shippingMethod.create({
        data: {
          name: "Standard Delivery",
          description: "Nationwide courier delivery in 3-5 business days",
          baseCost: 250,
          estimatedDaysMin: 3,
          estimatedDaysMax: 5,
          active: true,
        },
      });
    }
  });

  console.log("[prisma:seed] Completed idempotent baseline seed.");
}

main()
  .catch((error) => {
    console.error("[prisma:seed] Failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPrisma().$disconnect();
  });
