-- CreateTable
CREATE TABLE "ad_organic_metric" (
    "id" TEXT NOT NULL,
    "asin" TEXT NOT NULL,
    "marketplaceId" TEXT NOT NULL DEFAULT 'ATVPDKIKX0DER',
    "date" DATE NOT NULL,
    "sessions" INTEGER,
    "pageViews" INTEGER,
    "unitsOrdered" INTEGER,
    "orderedProductSales" DOUBLE PRECISION,
    "unitSessionPercentage" DOUBLE PRECISION,
    "buyBoxPercentage" DOUBLE PRECISION,
    "source" TEXT NOT NULL DEFAULT 'SP_API_OFFICIAL',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_organic_metric_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_keyword_share" (
    "id" TEXT NOT NULL,
    "searchQuery" TEXT NOT NULL,
    "asin" TEXT NOT NULL,
    "marketplaceId" TEXT NOT NULL DEFAULT 'ATVPDKIKX0DER',
    "periodType" TEXT NOT NULL,
    "periodStart" DATE NOT NULL,
    "searchQueryVolume" INTEGER,
    "asinImpressionShare" DOUBLE PRECISION,
    "asinClickShare" DOUBLE PRECISION,
    "asinPurchaseShare" DOUBLE PRECISION,
    "totalPurchaseRate" DOUBLE PRECISION,
    "source" TEXT NOT NULL DEFAULT 'SP_API_OFFICIAL',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_keyword_share_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ad_organic_metric_marketplaceId_date_idx" ON "ad_organic_metric"("marketplaceId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "ad_organic_metric_asin_marketplaceId_date_key" ON "ad_organic_metric"("asin", "marketplaceId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "ad_keyword_share_searchQuery_asin_marketplaceId_periodType__key" ON "ad_keyword_share"("searchQuery", "asin", "marketplaceId", "periodType", "periodStart");
