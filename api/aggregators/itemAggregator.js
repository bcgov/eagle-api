const mongoose = require('mongoose');

const constants = require('../helpers/constants').schemaTypes;
const parentRead = require('../helpers/parentRead');
const updateRules = require('../helpers/updateRules');

// Not in schemaTypes: search.js builds its dataset allow-list from those values, and there is no
// Vc dataset pipeline. Item reaches a Vc by _schemaName only.
const VC_SCHEMA = 'Vc';

// Gated on the parent's `read[]`. Project and ProjectNotification are parents themselves; List,
// Organization and InspectionElement carry no project reference to gate on.
const PROJECT_GATED_SCHEMAS = [
  constants.DOCUMENT,
  constants.COMMENT_PERIOD,
  VC_SCHEMA,
  constants.RECENT_ACTIVITY,
  constants.INSPECTION
];

/**
 * Reads the parent sets this schema's gate needs, for createItemAggr's `gate` argument. A schema
 * with no parent costs no query.
 */
exports.resolveParentGate = async (schemaName, roles) => {
  if (PROJECT_GATED_SCHEMAS.includes(schemaName)) {
    return { unreadableParentIds: await parentRead.unreadableParentIds(roles) };
  }

  if (schemaName === constants.COMMENT) {
    // The public sees a comment only under a period it can read; staff also see one whose period is gone.
    return updateRules.isPublicCaller(roles)
      ? { readablePeriodIds: await parentRead.readablePeriodIds(roles) }
      : { unreadablePeriodIds: await parentRead.unreadablePeriodIds(roles) };
  }

  return {};
};

/**
 * Creates an aggregate for an item.
 *
 * @param {string} itemId Object ID of item to retrieve
 * @param {string} schemaName Name of item schema
 * @param {array} roles List of user roles
 * @param {object} gate Parent ids from resolveParentGate
 * @returns {array} Aggregate for items
 */
exports.createItemAggr = (itemId, schemaName, roles, gate) => {
  // Fails closed: without the gate a caller would silently get an ungated pipeline.
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) {
    throw new TypeError('createItemAggr needs the gate object from resolveParentGate; the parent gate is not optional');
  }

  const aggregation = [];

  // Ensure 'public' is always included in roles for permission checks
  // Authenticated users should still see publicly available content
  const rolesWithPublic = roles.includes('public') ? roles : [...roles, 'public'];

  aggregation.push(
    {
      // Every model shares the epic collection: without the schema name, any allowed name reads any record.
      '$match': { _id: new mongoose.Types.ObjectId(itemId), _schemaName: schemaName }
    },
    {
      $redact: {
        $cond: {
          if: {
            // This way, if read isn't present, we assume public no roles array.
            $and: [
              { $cond: { if: '$read', then: true, else: false } },
              {
                $anyElementTrue: {
                  $map: {
                    input: '$read',
                    as: 'fieldTag',
                    in: { $setIsSubset: [['$$fieldTag'], rolesWithPublic] }
                  }
                }
              }
            ]
          },
          then: '$$KEEP',
          else: {
            $cond: { if: '$read', then: '$$PRUNE', else: '$$PRUNE' }
          }
        }
      }
    }
  );

  if (schemaName === constants.RECENT_ACTIVITY) {
    // A fetch by id is how staff open an archived Update, so only the public gate applies.
    aggregation.push(...updateRules.visibilityAggr(roles, { includeArchived: true }));
  }

  if (PROJECT_GATED_SCHEMAS.includes(schemaName)) {
    aggregation.push(...parentRead.parentReadMatch(gate.unreadableParentIds));
  } else if (schemaName === constants.COMMENT) {
    // A comment hangs off a comment period, which hangs off a project. Both levels gate it, and
    // both period sets already fold the project level in.
    aggregation.push(...(gate.readablePeriodIds
      ? parentRead.readablePeriodMatch(gate.readablePeriodIds)
      : parentRead.parentReadMatch(gate.unreadablePeriodIds, 'period')));
  }

  if (schemaName === constants.INSPECTION) {
    // pop elements and the project.
    aggregation.push(
      {
        '$lookup': {
          'from': 'epic',
          'localField': 'elements',
          'foreignField': '_id',
          'as': 'elements'
        }
      },
      {
        '$lookup': {
          'from': 'epic',
          'localField': 'project',
          'foreignField': '_id',
          'as': 'project'
        }
      },
      {
        '$addFields': {
          project: '$project',
        }
      },
      {
        '$unwind': {
          'path': '$project',
          'preserveNullAndEmptyArrays': true
        }
      }
    );
  } else if (schemaName === constants.INSPECTION_ELEMENT) {
    aggregation.push(
      {
        '$lookup': {
          'from': 'epic',
          'localField': 'items',
          'foreignField': '_id',
          'as': 'items'
        }
      }
    );
  }

  // The $redact above gates only the root record, not what $lookup joins afterwards.
  const joined = { [constants.INSPECTION]: 'elements', [constants.INSPECTION_ELEMENT]: 'items' }[schemaName];
  if (joined && updateRules.isPublicCaller(roles)) {
    aggregation.push({
      $addFields: {
        [joined]: {
          $filter: {
            input: `$${joined}`,
            as: 'row',
            cond: { $gt: [{ $size: { $setIntersection: [{ $ifNull: ['$$row.read', []] }, rolesWithPublic] } }, 0] }
          }
        }
      }
    });
  }

  return aggregation;
};
