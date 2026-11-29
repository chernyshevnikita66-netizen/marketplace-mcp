#!/usr/bin/env node
/**
 * CLI interface for Avito scraper
 */
import { Command } from 'commander';
import { config } from 'dotenv';
import { AvitoScraper } from './core/scraper.js';
import { ConsoleOutput } from './plugins/output/console.js';
import { JsonOutput } from './plugins/output/json.js';
// Load environment variables
config();
const program = new Command();
const consoleOutput = new ConsoleOutput();
const jsonOutput = new JsonOutput();
program
    .name('avito-scraper')
    .description('Scrape Avito marketplace for items')
    .version('1.0.0');
// Search command
program
    .command('search')
    .description('Search for items on Avito')
    .argument('<query>', 'Search query')
    .option('--price-min <number>', 'Minimum price', parseFloat)
    .option('--price-max <number>', 'Maximum price', parseFloat)
    .option('--location <id>', 'Location ID', parseInt)
    .option('--page <number>', 'Page number', parseInt, 1)
    .option('--sort <type>', 'Sort order (date|price_asc|price_desc)', 'default')
    .option('--output <file>', 'Save results to JSON file')
    .option('--headless <boolean>', 'Run browser in headless mode', (val) => val !== 'false', true)
    .option('--proxy-file <file>', 'Path to proxy list file')
    .option('--proxy-rotation <strategy>', 'Proxy rotation strategy (sequential|random|round-robin)', 'sequential')
    .option('--proxy-rotate-every <number>', 'Rotate proxy every N requests', parseInt)
    .action(async (query, options) => {
    const scraper = new AvitoScraper({
        headless: options.headless,
        proxy: options.proxyFile
            ? {
                enabled: true,
                listFile: options.proxyFile,
                rotation: options.proxyRotation,
                rotateEveryN: options.proxyRotateEvery,
                rotateOnError: true,
            }
            : undefined,
    });
    try {
        consoleOutput.displayInfo(`Ищем: "${query}"`);
        const filters = {
            query,
            priceMin: options.priceMin,
            priceMax: options.priceMax,
            locationId: options.location,
            page: options.page,
            sort: options.sort,
        };
        const results = await scraper.search(filters);
        // Display in console
        consoleOutput.displayResults(results);
        // Save to file if requested
        if (options.output) {
            await jsonOutput.saveResults(results, options.output);
            consoleOutput.displaySuccess(`Результаты сохранены в ${options.output}`);
        }
    }
    catch (error) {
        consoleOutput.displayError(error);
        process.exit(1);
    }
    finally {
        await scraper.close();
    }
});
// Details command
program
    .command('details')
    .description('Get detailed information about an item')
    .argument('<url>', 'Item URL')
    .option('--output <file>', 'Save details to JSON file')
    .option('--headless <boolean>', 'Run browser in headless mode', (val) => val !== 'false', true)
    .option('--proxy-file <file>', 'Path to proxy list file')
    .option('--proxy-rotation <strategy>', 'Proxy rotation strategy (sequential|random|round-robin)', 'sequential')
    .action(async (url, options) => {
    const scraper = new AvitoScraper({
        headless: options.headless,
        proxy: options.proxyFile
            ? {
                enabled: true,
                listFile: options.proxyFile,
                rotation: options.proxyRotation,
                rotateOnError: true,
            }
            : undefined,
    });
    try {
        consoleOutput.displayInfo(`Получаем детали: ${url}`);
        const details = await scraper.getItemDetails(url);
        // Display in console
        consoleOutput.displayDetails(details);
        // Save to file if requested
        if (options.output) {
            await jsonOutput.saveDetails(details, options.output);
            consoleOutput.displaySuccess(`Детали сохранены в ${options.output}`);
        }
    }
    catch (error) {
        consoleOutput.displayError(error);
        process.exit(1);
    }
    finally {
        await scraper.close();
    }
});
// Search all pages command
program
    .command('search-all')
    .description('Search all pages and save results')
    .argument('<query>', 'Search query')
    .requiredOption('--output <file>', 'Output JSON file (required)')
    .option('--price-min <number>', 'Minimum price', parseFloat)
    .option('--price-max <number>', 'Maximum price', parseFloat)
    .option('--location <id>', 'Location ID', parseInt)
    .option('--sort <type>', 'Sort order (date|price_asc|price_desc)', 'default')
    .option('--headless <boolean>', 'Run browser in headless mode', (val) => val !== 'false', true)
    .option('--proxy-file <file>', 'Path to proxy list file')
    .option('--proxy-rotation <strategy>', 'Proxy rotation strategy (sequential|random|round-robin)', 'sequential')
    .option('--proxy-rotate-every <number>', 'Rotate proxy every N requests', parseInt)
    .action(async (query, options) => {
    const scraper = new AvitoScraper({
        headless: options.headless,
        proxy: options.proxyFile
            ? {
                enabled: true,
                listFile: options.proxyFile,
                rotation: options.proxyRotation,
                rotateEveryN: options.proxyRotateEvery,
                rotateOnError: true,
            }
            : undefined,
    });
    try {
        consoleOutput.displayInfo(`Ищем на всех страницах: "${query}"`);
        const filters = {
            query,
            priceMin: options.priceMin,
            priceMax: options.priceMax,
            locationId: options.location,
            sort: options.sort,
        };
        const allResults = [];
        let count = 0;
        for await (const result of scraper.searchAllPages(filters)) {
            allResults.push(result);
            count++;
            if (count % 10 === 0) {
                consoleOutput.displayInfo(`Собрано ${count} объявлений...`);
            }
        }
        consoleOutput.displaySuccess(`Всего собрано: ${allResults.length} объявлений`);
        // Save to file
        await jsonOutput.saveResults(allResults, options.output);
        consoleOutput.displaySuccess(`Результаты сохранены в ${options.output}`);
    }
    catch (error) {
        consoleOutput.displayError(error);
        process.exit(1);
    }
    finally {
        await scraper.close();
    }
});
program.parse();
//# sourceMappingURL=cli.js.map