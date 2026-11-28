import { NextRequest, NextResponse } from 'next/server';
import { getPrisma } from '@/lib/prisma';
import { parseCSVFile, defaultMappings, detectCategory } from '@/lib/csv-parser';
import { computeContentHash } from '@/lib/utils';
import type { CSVFieldMapping, Institution, ParsedTransaction } from '@/types';
import type { Prisma } from '@/lib/generated/prisma/client';
import { requireAdmin } from '@/lib/authorization';

function computeSequencedHashes(transactions: ParsedTransaction[]): string[] {
  const baseHashCounts = new Map<string, number>();

  return transactions.map((tx) => {
    const baseHash = computeContentHash(tx.originalData);
    const sequence = baseHashCounts.get(baseHash) ?? 0;
    baseHashCounts.set(baseHash, sequence + 1);
    return computeContentHash({ ...tx.originalData, _seq: sequence });
  });
}

export async function POST(request: NextRequest) {
  const authResult = await requireAdmin();
  if ('response' in authResult) return authResult.response;

  try {
    const prisma = await getPrisma();
    const formData = await request.formData();
    const file = formData.get('file') as File;
    const institution = formData.get('institution') as Institution;
    const accountId = formData.get('accountId') as string | null;
    const cutoffDateStr = formData.get('cutoffDate') as string | null;

    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }

    if (!institution) {
      return NextResponse.json({ error: 'Institution is required' }, { status: 400 });
    }

    // Read file content
    const fileContent = await file.text();

    // Get or create CSV mapping
    let csvMapping = await prisma.cSVMapping.findUnique({
      where: { institution },
    });

    if (!csvMapping) {
      // Create default mapping if it doesn't exist
      const defaultConfig = defaultMappings[institution];
      csvMapping = await prisma.cSVMapping.create({
        data: {
          institution,
          fieldMapping: defaultConfig.fieldMapping as unknown as Prisma.InputJsonValue,
          dateFormat: defaultConfig.dateFormat,
          invertAmount: defaultConfig.invertAmount,
          skipPatterns: defaultConfig.skipPatterns ?? [],
        },
      });
    }

    // Parse CSV
    const config = {
      institution,
      fieldMapping: csvMapping.fieldMapping as unknown as CSVFieldMapping,
      dateFormat: csvMapping.dateFormat,
      invertAmount: csvMapping.invertAmount,
      skipPatterns: csvMapping.skipPatterns,
    };

    const { transactions: parsedTransactions, invalidRows } = parseCSVFile(fileContent, config);
    if (invalidRows.length > 0) {
      console.warn(`Skipped ${invalidRows.length} invalid row(s) in ${file.name}:`, invalidRows);
    }
    // Report how many rows couldn't be read, with a few examples for the UI
    const invalidRowsSummary = {
      invalidRows: invalidRows.length,
      invalidRowSamples: invalidRows.slice(0, 5),
    };

    // Apply cutoff date filter
    let filteredTransactions = parsedTransactions;
    let skippedByCutoff = 0;
    if (cutoffDateStr) {
      const parsed = new Date(cutoffDateStr);
      const cutoffDate = new Date(
        Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()),
      );
      filteredTransactions = parsedTransactions.filter((t) => t.date >= cutoffDate);
      skippedByCutoff = parsedTransactions.length - filteredTransactions.length;
    }

    // If accountId is provided but nothing passed the cutoff filter, return early
    if (accountId && filteredTransactions.length === 0) {
      return NextResponse.json({
        success: true,
        imported: 0,
        skipped: 0,
        skippedByCutoff,
        total: parsedTransactions.length,
        ...invalidRowsSummary,
        preview: [],
      });
    }

    // If accountId is provided, import the transactions
    if (accountId && filteredTransactions.length > 0) {
      const now = new Date();

      // Fetch categories for automatic category detection
      const categories = await prisma.category.findMany({
        select: { id: true, name: true, keywords: true },
      });

      // Build a map of category names to IDs for CSV-provided categories
      const categoryNameToId = new Map(categories.map((c) => [c.name.toLowerCase(), c.id]));

      // Compute hashes with sequence numbers for identical rows
      const contentHashes = computeSequencedHashes(filteredTransactions);

      // Collect all unique tags from filtered transactions
      const allTagNames = new Set<string>();
      filteredTransactions.forEach((tx) => {
        tx.tags?.forEach((tag) => allTagNames.add(tag));
      });

      // Upsert all tags
      const tagNameToId = new Map<string, string>();
      if (allTagNames.size > 0) {
        await Promise.all(
          Array.from(allTagNames).map(async (tagName) => {
            const tag = await prisma.tag.upsert({
              where: { name: tagName },
              update: {},
              create: { name: tagName },
            });
            tagNameToId.set(tagName, tag.id);
          }),
        );
      }

      const result = await prisma.transaction.createMany({
        data: filteredTransactions.map((tx, index) => ({
          accountId,
          date: tx.date,
          description: tx.description,
          amount: tx.amount,
          categoryId: tx.category
            ? (categoryNameToId.get(tx.category.toLowerCase()) ?? null)
            : detectCategory(tx.description, categories),
          originalData: tx.originalData as Prisma.InputJsonValue,
          contentHash: contentHashes[index],
          importedAt: now,
        })),
        skipDuplicates: true,
      });

      const importedCount = result.count;
      const skippedCount = filteredTransactions.length - importedCount;

      // Create tag associations for imported transactions
      if (tagNameToId.size > 0 && importedCount > 0) {
        // Query back the transactions we just created by their content hashes
        const createdTransactions = await prisma.transaction.findMany({
          where: {
            accountId,
            contentHash: { in: contentHashes },
          },
          select: { id: true, contentHash: true },
        });

        // Build a map from contentHash to transaction ID
        const hashToTxId = new Map(createdTransactions.map((tx) => [tx.contentHash, tx.id]));

        // Build tag associations
        const tagAssociations: { transactionId: string; tagId: string }[] = [];
        filteredTransactions.forEach((tx, index) => {
          const txId = hashToTxId.get(contentHashes[index]);
          if (txId && tx.tags) {
            tx.tags.forEach((tagName) => {
              const tagId = tagNameToId.get(tagName);
              if (tagId) {
                tagAssociations.push({ transactionId: txId, tagId });
              }
            });
          }
        });

        // Create tag associations (skip duplicates in case of re-import)
        if (tagAssociations.length > 0) {
          await prisma.transactionTag.createMany({
            data: tagAssociations,
            skipDuplicates: true,
          });
        }
      }

      // Create import history record
      await prisma.importHistory.create({
        data: {
          fileName: file.name,
          institution,
          accountId,
          rowsImported: importedCount,
        },
      });

      // Query back up to 5 of the just-imported transactions for preview
      const preview = await prisma.transaction.findMany({
        where: {
          accountId,
          importedAt: now,
        },
        include: {
          category: { select: { name: true } },
        },
        orderBy: { date: 'desc' },
        take: 5,
      });

      return NextResponse.json({
        success: true,
        imported: importedCount,
        skipped: skippedCount,
        skippedByCutoff,
        total: parsedTransactions.length,
        ...invalidRowsSummary,
        preview,
      });
    }

    // Just return parsed count if no accountId (no import happened)
    return NextResponse.json({
      success: true,
      preview: [],
      parsedCount: parsedTransactions.length,
      ...invalidRowsSummary,
    });
  } catch (error) {
    console.error('Error uploading CSV:', error);
    return NextResponse.json({ error: 'Failed to process CSV file' }, { status: 500 });
  }
}
