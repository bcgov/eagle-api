const defaultLog = require('winston').loggers.get('default');
const mongoose = require('mongoose');
const qs = require('qs');

const Actions = require('../helpers/actions');
const Utils = require('../helpers/utils');
const analytics = require('../helpers/analytics');
const constants = require('../helpers/constants').schemaTypes;
const { COMMENT_PUBLIC_FIELDS } = require('../helpers/constants');

const documentAggregator = require('../aggregators/documentAggregator');
const projectAggregator = require('../aggregators/projectAggregator');
const cacAggregator = require('../aggregators/cacAggregator');
const groupAggregator = require('../aggregators/groupAggregator');
const userAggregator = require('../aggregators/userAggregator');
const recentActivityAggregator = require('../aggregators/recentActivityAggregator');
const inspectionAggregator = require('../aggregators/inspectionAggregator');
const notificationProjectAggregator = require('../aggregators/notificationProjectAggregator');
const itemAggregator = require('../aggregators/itemAggregator');
const commentPeriodAggregator = require('../aggregators/commentPeriodAggregator');
const searchAggregator = require('../aggregators/searchAggregator');
const aggregateHelper = require('../helpers/aggregators');
const parentRead = require('../helpers/parentRead');
const updateRules = require('../helpers/updateRules');

// Pagination limits
const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX_PUBLIC = 1000;  // unauthenticated requests
const PAGE_SIZE_MAX_AUTH   = 1000; // authenticated staff requests
const PAGE_SIZE_MAX_LIST   = 500;  // List dataset (reference/dropdown data)

// Project fields that hold ids until addProjectLookupAggrs joins them.
const PROJECT_JOINED_FIELDS = ['proponent', 'currentPhaseName', 'eacDecision', 'CEAAInvolvement', 'applicableRegulation'];
// Project fields still on the root before the page is cut; unwindProjectData copies them into default after it.
const PROJECT_ROOT_SORT_FIELDS = ['_id', ...aggregateHelper.PROJECT_ROOT_FIELDS];

const PUBLIC_COMMENT_ITEM_FIELDS = ['_id', '_schemaName', ...COMMENT_PUBLIC_FIELDS];

// A public caller gets only the public comment fields; the author stays hidden unless the commenter chose to show it.
const commentItemView = (item, isAuthenticated) => {
  const view = isAuthenticated
    ? { ...item }
    : Object.fromEntries(PUBLIC_COMMENT_ITEM_FIELDS.filter(f => f in item).map(f => [f, item[f]]));
  if (item.isAnonymous !== false) {
    delete view.author;
  }
  return view;
};

const searchCollection = async function (roles, keywords, schemaName, pageNum, pageSize, project, projectLegislation, sortField = undefined, sortDirection = undefined, caseSensitive, populate = false, and, or, sortingValue, categorized, fuzzy, signedIn) {
  defaultLog.debug('collation:', aggregateHelper.AGGREGATE_COLLATION);
  defaultLog.debug('populate:', populate);

  // Decode any parameters here that may arrive encoded.
  const decodedKeywords = keywords ? decodeURIComponent(keywords) : undefined;

  // Create appropriate aggregations for the schema.
  let schemaAggregation;
  let matchAggregation;
  let regexKeywordAggregation = [];
  // RecentActivity paginates inside a $facet below, so its gate is kept here to be hoisted ahead
  // of the $skip/$limit. Every other dataset gates inside its own schema pipeline.
  let parentGateAggregation = [];
  switch (schemaName) {
  case constants.DOCUMENT: {
    matchAggregation = await documentAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, categorized, roles, signedIn);
    const unreadableParentIds = await parentRead.unreadableParentIds(roles);
    schemaAggregation = await documentAggregator.createDocumentAggr(populate, roles, sortingValue, sortField, sortDirection, pageNum, pageSize, unreadableParentIds);
    break;
  }
  case constants.PROJECT:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles, fuzzy);
    schemaAggregation = projectAggregator.createProjectAggr(projectLegislation);
    break;
  case constants.CAC:
    matchAggregation = await cacAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    // None needed
    schemaAggregation = [];
    break;
  case constants.GROUP:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    schemaAggregation = groupAggregator.createGroupAggr(populate);
    break;
  case constants.USER:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    schemaAggregation = userAggregator.createUserAggr(populate);
    break;
  case constants.RECENT_ACTIVITY: {
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    const unreadableParentIds = await parentRead.unreadableParentIds(roles);
    // A staff caller filtering on status (and=status=archived) asked for archived Updates.
    const gateOptions = { includeArchived: [and, or].some(filter => filter && 'status' in qs.parse(filter)) };
    parentGateAggregation = recentActivityAggregator.createGateAggr(unreadableParentIds, roles, gateOptions);
    schemaAggregation = recentActivityAggregator.createRecentActivityAggr(populate, unreadableParentIds, roles, gateOptions);
    break;
  }
  // NOTE: RecentActivity with populate uses an optimized pipeline (see below)
  // that paginates before $lookup unless the sort needs a joined project field.
  case constants.INSPECTION: {
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    const unreadableParentIds = await parentRead.unreadableParentIds(roles);
    schemaAggregation = inspectionAggregator.createInspectionAggr(populate, unreadableParentIds);
    break;
  }
  case constants.INSPECTION_ELEMENT:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    schemaAggregation = inspectionAggregator.createInspectionElementAggr(populate);
    break;
  case constants.PROJECT_NOTIFICATION:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    schemaAggregation = notificationProjectAggregator.createNotificationProjectAggr(populate);
    break;
  case constants.LIST:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    break;
  case constants.COMMENT_PERIOD: {
    // Comment Periods are searched via project name, need to add keyword after schemaAggregation to match on project.name
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, '', false, or, and, roles);
    const unreadableParentIds = await parentRead.unreadableParentIds(roles);
    schemaAggregation = commentPeriodAggregator.createCommentPeriodAggr(populate, unreadableParentIds);
    regexKeywordAggregation = await searchAggregator.createRegexForProjectLookupAggr(decodedKeywords, caseSensitive);
    break;
  }
  case constants.ORGANIZATION:
    matchAggregation = await searchAggregator.createMatchAggr(schemaName, project, decodedKeywords, caseSensitive, or, and, roles);
    break;
  default:
    matchAggregation = null;
    schemaAggregation = null;
    break;
  }

  // A match aggregation must exist.
  if (!matchAggregation) {
    throw new Error('Search missing match aggregation');
  }

  // keyword regex
  let keywordRegexFilter = [];//!fuzzy && decodedKeywords ? searchAggregator.createKeywordRegexAggr(decodedKeywords, schemaName) : [];

  // Create the sorting and paging aggregations.
  // For Document schema, the sorting and pagination pipelines have already been added for performance purpose
  const resultAggr = (schemaName === constants.DOCUMENT?searchAggregator.createResultAggregator():
    aggregateHelper.createSortingPagingAggr(schemaName, sortingValue, sortField, sortDirection, pageNum, pageSize));

  // Combine all the aggregations.
  let aggregation;

  // Cut the page before $lookup so only pageSize rows are joined, unless the sort needs a joined project field.
  if (schemaName === constants.RECENT_ACTIVITY && populate && schemaAggregation && schemaAggregation.length > 0) {
    const sorting = Boolean(sortField && sortDirection);
    // With no sortBy, _id alone keeps pages stable.
    const pageStages = [{ $sort: Utils.withIdTiebreak(sorting ? sortingValue : {}) }, { $skip: pageNum * pageSize }, { $limit: pageSize }];
    // The gate leads schemaAggregation; run it before the page is cut so a hidden row neither
    // takes a slot on the page nor counts towards the total.
    const populateStages = schemaAggregation.slice(parentGateAggregation.length);
    // project holds an id until populate joins it, so a sort on its fields must wait for the join.
    const sortsOnJoin = sorting && Object.keys(sortingValue).some(key => key.startsWith('project.'));
    aggregation = [
      ...matchAggregation,
      ...parentGateAggregation,
      ...keywordRegexFilter,
      {
        $facet: {
          searchResults: sortsOnJoin ? [...populateStages, ...pageStages] : [...pageStages, ...populateStages],
          meta: [{ $count: 'searchResultsTotal' }]
        }
      }
    ];
  } else if (schemaName === constants.PROJECT && (!projectLegislation || projectLegislation === 'default') && schemaAggregation && schemaAggregation.length > 1) {
    // Run setProjectDefault first so the sort can use default.<field>, then cut the page
    // before the lookups unless the sort needs a joined field.
    const preSortStage = schemaAggregation[0]; // $addFields { default: ... }
    const postPaginationStages = schemaAggregation.slice(1); // lookups + replaceRoot

    const sorting = Boolean(sortField && sortDirection);
    const sortsOnJoin = sorting && Object.keys(sortingValue).some(key => PROJECT_JOINED_FIELDS.includes(key.split('.')[0]));
    const projectSort = {};
    for (const [key, val] of Object.entries(sortingValue)) {
      if (sortsOnJoin) {
        // After the join a bare joined field is a whole document; order by the name the admin table shows.
        projectSort[PROJECT_JOINED_FIELDS.includes(key) ? `${key}.name` : key] = val;
      } else {
        // Before $replaceRoot, name/type/region live inside the default sub-document.
        projectSort[PROJECT_ROOT_SORT_FIELDS.includes(key) ? key : `default.${key}`] = val;
      }
    }
    const pageStages = [
      { $sort: Utils.withIdTiebreak(sorting ? projectSort : {}) },
      { $skip: pageNum * pageSize },
      { $limit: pageSize }
    ];

    aggregation = [
      ...matchAggregation,
      ...keywordRegexFilter,
      preSortStage,
      {
        $facet: {
          searchResults: sortsOnJoin ? [...postPaginationStages, ...pageStages] : [...pageStages, ...postPaginationStages],
          meta: [{ $count: 'searchResultsTotal' }]
        }
      }
    ];
  } else if (!schemaAggregation) {
    aggregation = [...matchAggregation, ...keywordRegexFilter, ...resultAggr];
  } else {
    aggregation = [...matchAggregation, ...schemaAggregation, ...keywordRegexFilter, ...regexKeywordAggregation, ...resultAggr];
  }

  return new Promise(function (resolve, reject) {
    var collectionObj = mongoose.model(schemaName);

    collectionObj.aggregate(aggregation)
      .allowDiskUse(true)
      .collation(aggregateHelper.AGGREGATE_COLLATION)
      .option('maxTimeMS', aggregateHelper.AGGREGATE_MAX_TIME_MS)
      .exec()
      .then(function (data) {
        resolve(Utils.filterData(schemaName, data, roles));
      }, reject);
  });
};

const executeQuery = async function (args, res) {
  const _id = args.swagger.params._id ? args.swagger.params._id.value : null;
  const roles = args.swagger.params.auth_payload ? args.swagger.params.auth_payload.realm_access.roles : ['public'];
  const keywords = args.swagger.params.keywords.value;
  const dataset = args.swagger.params.dataset.value;
  const project = args.swagger.params.project.value;
  const populate = args.swagger.params.populate ? args.swagger.params.populate.value : false;
  // swagger-security.js always sets auth_payload (synthetic public payload for unauthenticated routes).
  // Distinguish real auth by checking roles: synthetic public = ['public'] only.
  const isAuthenticated = !(roles.length === 1 && roles[0] === 'public');
  const pageNum = args.swagger.params.pageNum.value || 0;
  const rawPageSize = args.swagger.params.pageSize.value || PAGE_SIZE_DEFAULT;
  if (rawPageSize < 0) {
    return Actions.sendResponse(res, 400, { message: 'pageSize must be a positive integer' });
  }
  let maxPageSize = dataset === constants.LIST ? PAGE_SIZE_MAX_LIST : (isAuthenticated ? PAGE_SIZE_MAX_AUTH : PAGE_SIZE_MAX_PUBLIC);
  if (!isAuthenticated && dataset === constants.DOCUMENT) {
    maxPageSize = 100;
  }
  const pageSize = Math.min(rawPageSize, maxPageSize);
  const projectLegislation = args.swagger.params.projectLegislation.value || '';
  // Normalize sortBy to always be an array; swagger may pass a single string when only one sort field is provided.
  const sortByRaw = args.swagger.params.sortBy.value ? args.swagger.params.sortBy.value : keywords ? ['-score'] : [];
  const sortBy = Array.isArray(sortByRaw) ? sortByRaw : [sortByRaw];
  const caseSensitive = args.swagger.params.caseSensitive ? args.swagger.params.caseSensitive.value : false;
  const and = args.swagger.params.and ? args.swagger.params.and.value : '';
  const or = args.swagger.params.or ? args.swagger.params.or.value : '';
  const categorized = args.swagger.params.categorized ? args.swagger.params.categorized.value : null;
  const fuzzy = args.swagger.params.fuzzy.value ? args.swagger.params.fuzzy.value : false;

  defaultLog.debug('Searching keywords:', keywords);
  defaultLog.debug('Fuzzy text search:', fuzzy);
  defaultLog.debug('Searching datasets:', dataset);
  defaultLog.debug('Searching project:', project);
  defaultLog.debug('pageNum:', pageNum);
  defaultLog.debug('pageSize:', pageSize);
  defaultLog.debug('sortBy:', sortBy);
  defaultLog.debug('caseSensitive:', caseSensitive);
  defaultLog.debug('and:', and);
  defaultLog.debug('or:', or);
  defaultLog.debug('_id:', _id);
  defaultLog.debug('populate:', populate);
  defaultLog.debug('roles:', roles);

  if (args.swagger.params.project && args.swagger.params.project.value && !mongoose.Types.ObjectId.isValid(project)) {
    return Actions.sendResponse(res, 400, { });
  }
  if (_id && !mongoose.Types.ObjectId.isValid(_id)) {
    return Actions.sendResponse(res, 400, { });
  }

  // Validate dataset parameter
  if (!dataset) {
    defaultLog.error('Missing required parameter: dataset');
    return Actions.sendResponse(res, 400, { error: 'Missing required parameter: dataset' });
  }
  const validDatasets = Object.values(constants);
  if (!validDatasets.includes(dataset)) {
    defaultLog.error('Invalid dataset:', dataset);
    return Actions.sendResponse(res, 400, { error: `Invalid dataset: ${dataset}. Must be one of: ${validDatasets.join(', ')}` });
  }

  await Utils.recordAction('Search', keywords, args.swagger.params.auth_payload ? args.swagger.params.auth_payload.preferred_username : 'public');

  let sortDirection = undefined;
  let sortField = undefined;
  const sortingValue = {};

  sortBy.forEach((value) => {
    // To handle multiple sort values passed by comma delimiter which occurs when multiple sort by fields are used (somehow)
    if (value.includes(",")){
      let sortParams = value.split(",");
      sortParams.forEach((sortValue)=>{
        sortDirection = sortValue.charAt(0) === '-' ? -1 : 1;
        sortField = sortValue.slice(1);
        sortingValue[sortField] = sortDirection;
      });
    } else {
      sortDirection = value.charAt(0) === '-' ? -1 : 1;
      sortField = value.slice(1);
      if (!Object.prototype.hasOwnProperty.call(sortingValue, sortField) && sortField && sortField !== '') {
        sortingValue[sortField] = sortDirection;
      }
    }
  });

  if (sortField === '') {
    sortField = sortBy[0];
  }

  // Unsorted readers asking for more than the public Document cap never page, so give them the
  // newest rows; at or under the cap, paging readers keep _id ascending.
  if (!isAuthenticated && dataset === constants.DOCUMENT && sortBy.length === 0 && rawPageSize > pageSize) {
    sortField = '_id';
    sortDirection = -1;
    sortingValue._id = -1;
  }

  if (dataset === constants.RECENT_ACTIVITY && updateRules.isPublicCaller(roles)) {
    const hidden = updateRules.hiddenKeys([and, or].flatMap(filter => Object.keys(qs.parse(filter || ''))).concat(Object.keys(sortingValue)));
    if (hidden.length) {
      defaultLog.warn('Public search on hidden Update fields refused:', hidden);
      return Actions.sendResponse(res, 400, { message: `Cannot filter or sort on ${[...new Set(hidden)].join(', ')}` });
    }
  }

  defaultLog.info('sortingValue:', sortingValue);
  defaultLog.info('sortField:', sortField);
  defaultLog.info('sortDirection:', sortDirection);

  if (dataset === constants.LIST) {
    // List dataset is reference dropdown metadata. Bypass heavy facet/redact aggregation for performance.
    const ListModel = mongoose.model('List');
    const rolesWithPublic = roles.includes('public') ? roles : [...roles, 'public'];

    const items = await ListModel.find({
      _schemaName: 'List',
      isDeleted: { $ne: true },
      $or: [
        { read: { $exists: false } },
        { read: { $size: 0 } },
        { read: { $in: rolesWithPublic } }
      ]
    })
    .sort({ listOrder: 1, name: 1 })
    .collation(aggregateHelper.AGGREGATE_COLLATION)
    .exec();

    const collectionData = [{
      searchResults: Utils.filterData('List', items, roles),
      meta: [{ searchResultsTotal: items.length }]
    }];

    return Actions.sendResponse(res, 200, collectionData);
  }

  if (dataset !== constants.ITEM) {
    const collectionData = await searchCollection(roles, keywords, dataset, pageNum, pageSize, project, projectLegislation, sortField, sortDirection, caseSensitive, populate, and, or, sortingValue, categorized, fuzzy, isAuthenticated);

    // Only a keyword search counts: this endpoint also serves plain browse and filter requests, and
    // those would drown the searches someone actually typed.
    if (keywords) {
      analytics.trackEvent(
        'Search Executed',
        { dataset: dataset, keywords: keywords, project_id: project ? String(project) : undefined },
        { userId: isAuthenticated ? args.swagger.params.auth_payload.sub : undefined }
      );
    }

    return Actions.sendResponse(res, 200, collectionData);

  } else if (dataset === constants.ITEM) {
    const schemaNameVal = args.swagger.params._schemaName.value;
    const allowedSchemas = mongoose.modelNames();

    if (!allowedSchemas.includes(schemaNameVal)) {
      defaultLog.warn('Search attempted on invalid schema: %s', schemaNameVal);
      return Actions.sendResponse(res, 400, { message: 'Invalid search schema' });
    }

    const collectionObj = mongoose.model(schemaNameVal);
    const gate = await itemAggregator.resolveParentGate(schemaNameVal, roles);
    const aggregation = itemAggregator.createItemAggr(args.swagger.params._id.value, schemaNameVal, roles, gate);
    const data = await collectionObj.aggregate(aggregation).allowDiskUse(true);

    // Keyed on each record's own schema as well as the requested one, in case a record of another
    // schema ever gets past the $match.
    const isSchema = (item, schemaName) => schemaNameVal === schemaName || item._schemaName === schemaName;

    // filterData strips fields in place.
    Utils.filterData(constants.PROJECT, data.filter(item => isSchema(item, constants.PROJECT)), roles);
    Utils.filterData(constants.ORGANIZATION, data.filter(item => isSchema(item, constants.ORGANIZATION)), roles);
    Utils.filterData(constants.INSPECTION, data.filter(item => isSchema(item, constants.INSPECTION)), roles);

    const results = data.map(item => (isSchema(item, constants.COMMENT) ? commentItemView(item, isAuthenticated) : item));

    return Actions.sendResponse(res, 200, results);
  } else {
    defaultLog.warn('search.js executeQuery: bad request — missing schemaName');
    return Actions.sendResponse(res, 400, {});
  }
};

/***** Exported functions  *****/
exports.publicGet = async function (args, res) {
  await executeQuery(args, res);
};

exports.protectedGet = async function (args, res) {
  await executeQuery(args, res);
};

exports.protectedOptions = function (args, res) {
  res.status(200).send();
};

